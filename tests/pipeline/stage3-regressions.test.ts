import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ArchitectOutputSchema } from '../../src/agents/index.js';
import { parseMigrationSpec } from '../../src/spec/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import { AamfRuntime } from '../../src/pipeline/index.js';
import { MockAdapter, createFailCapableMockSandbox as createMockSandbox, createFakeSourceIndex, createStage3Harness, passingTaskAudit, writeTargetFile } from '../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-regressions');

afterAll(async () => {
  await cleanup();
});

describe.concurrent('Stage 3 Audit, Retry & Hydration Regressions', () => {
  it('Issue 1: re-audit launch error preserves frozenQueue as unresolved (never falsely certifies)', async () => {
    const root = await makeTempDir('issue1-reaudit-err');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue1-reaudit',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
    });

    let auditCalls = 0;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-issue1',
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
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'impl', taskId: req.taskId, } };
        }
        if (req.role === 'auditor') {
          if (req.taskId) return { json: passingTaskAudit };
          auditCalls += 1;
          if (auditCalls === 1) {
            return {
              json: {
                status: 'completed',
                summary: 'found parity bug',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [{ id: 'parity:crates/core/src/core.rs:core_fn', severity: 'critical', category: 'parity', message: 'broken overflow', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'] }],
              },
            };
          }
          // Re-audit crashes / fails to launch -> MUST NOT clear frozenQueue or certify!
          return { fail: 'CLI crashed during re-audit' };
        }
        if (req.role === 'resolver') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// fix attempt\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'fix', resolvedFindingIds: ['parity:crates/core/src/core.rs:core_fn'], unresolvedFindingIds: [], } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(auditCalls).toBe(2);
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('provisional');
    expect(cert?.openAuditDebt?.map((f) => f.id)).toEqual(['parity:crates/core/src/core.rs:core_fn']);
  });

  it('Issue 7 & 13: ignores minor out-of-unit findings, discharges major routed findings with Stage 5 verdicts, and parses architect cycle breaks', async () => {
    // Issue 13 schema check
    const parsedArch = ArchitectOutputSchema.safeParse({
      status: 'completed',
      summary: 'arch with cycleBreaks',
      outputFiles: [],
      units: [
        { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
      ],
      patterns: '# Patterns',
      cycleBreaks: [{ fromUnit: 'u1', toUnit: 'u2', contract: 'Opaque handle trait' }],
    });
    expect(parsedArch.success).toBe(true);

    // Issue 7 end-to-end without operator differential oracle -> built-and-audited!
    const root = await makeTempDir('issue7-routed-audit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue7-routed',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
      verification: { sampleRate: 0 },
    });

    let stage5VerdictSawRouted = false;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-issue7',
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
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'impl', taskId: req.taskId, } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'core') {
            // Emit one minor and one major out-of-unit finding -> unit certifies cleanly,
            // Only the major finding is routed to Stage 5.
            return {
              json: {
                status: 'completed',
                summary: 'in-unit ok, out-of-unit notes',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  { id: 'doc:README.md:minor-typo', severity: 'minor', category: 'doc', message: 'minor typo', filePath: 'README.md' },
                  { id: 'doc:LICENSE.md:missing-header', severity: 'major', category: 'doc', message: 'check root license', filePath: 'LICENSE.md', repairPaths: ['LICENSE.md'] },
                ],
              },
            };
          }
          if (req.prompt.includes('Cross-Unit Final Audit Scope')) {
            expect(req.prompt).not.toContain('check root license');
            return {
              json: {
                status: 'completed', summary: 'Stage 5 discovery passed', outputFiles: [], findings: [],
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              },
            };
          }
          stage5VerdictSawRouted =
            req.prompt.includes('Focused Obligation Verdict Scope')
            && req.prompt.includes('check root license')
            && !req.prompt.includes('minor typo');
          return {
            json: {
              status: 'completed',
              summary: 'Stage 5 focused verdict verified the routed finding',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/core.rs', 'LICENSE.md'], checkedSymbols: ['core_fn'] },
              verdicts: [{
                findingId: /`(routed-audit:workspace:[^`]+)`/.exec(req.prompt)?.[1],
                status: 'confirmed-fixed',
                evidence: 'Verified upstream license in LICENSE.md',
              }],
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(stage5VerdictSawRouted).toBe(true);
    expect(res.stage5?.assuranceLevel).toBe('built-and-audited');
  });

  it('Issue 6 & 8: Phase 3B audit-resolver apiChangeRequest preserves prior gate edits and does NOT burn an audit round; auditor apiChangeRequest triggers evolution', async () => {
    const root = await makeTempDir('issue6-8-audit-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue6-8-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
    });

    let appResolverCalls = 0;
    let coreEvolvedFromAudit = false;
    let sawAppFixOnReaudit = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i68',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const uid = req.unitId!;
          await writeTargetFile(req.cwd, `crates/${uid}/src/${uid}.rs`, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { json: { status: 'completed', summary: uid, taskId: req.taskId, } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'core') {
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
          }
          const appTxt = await readFile(join(req.cwd, 'crates/app/src/app.rs'), 'utf-8');
          if (appTxt.includes('APP_RESOLVED_AFTER_EVO')) {
            sawAppFixOnReaudit = true;
            return { json: { status: 'completed', summary: 'fixed', outputFiles: [], coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] }, findings: [], verdicts: [{ findingId: 'parity:crates/app/src/app.rs:app_fn', status: 'confirmed-fixed', evidence: 'verified crates/app/src/app.rs' }] } };
          }
          return {
            json: {
              status: 'completed',
              summary: 'needs upstream helper',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
              findings: [{ id: 'parity:crates/app/src/app.rs:app_fn', severity: 'major', category: 'parity', message: 'needs core::extra()', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
            },
          };
        }
        if (req.role === 'resolver') {
          if (req.unitId === 'core') {
            coreEvolvedFromAudit = true;
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\npub fn extra() -> i32 { 7 }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'added extra', resolvedFindingIds: [], unresolvedFindingIds: [], } };
          }
          appResolverCalls += 1;
          if (appResolverCalls === 1) {
            // Round 1 requests upstream evolution -> MUST NOT burn the single allowed audit round!
            return {
              json: {
                status: 'failed',
                summary: 'requesting core::extra()',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
                apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'audit requires extra', proposedApi: 'pub fn extra() -> i32' },
              },
            };
          }
          // Second resolver call (still round 1!) edits app.rs after rebase
          await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// APP_RESOLVED_AFTER_EVO\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'fixed app', resolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'], unresolvedFindingIds: [], } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(coreEvolvedFromAudit).toBe(true);
    expect(appResolverCalls).toBe(2);
    expect(sawAppFixOnReaudit).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'app')?.status).toBe('certified');
  });

  it('Issue 10: failed-attempt hydration creates nested parent directories via ensureDir before writeFile', async () => {
    const root = await makeTempDir('issue10-nested-hydration');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue10-nested',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
      verification: { sampleRate: 0, maxTaskRetries: 0 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]);
    let failTest = true;
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i10',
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
            // Write into a brand-new deeply nested subdir that does not exist on the base tree!
            await writeTargetFile(req.cwd, 'crates/core/src/deep/nested/helper.rs', '// NESTED_PARTIAL_ATTEMPT\npub fn h() -> i32 { 1 }\n');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'nested', taskId: req.taskId, } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          if (req.command.includes('mock-test') && failTest) {
            return { exitCode: 1, stdout: 'FAILED', stderr: '', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/failed after 1 attempt/);

    failTest = false;
    let restoredNested = '';
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i10',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'implementer') {
          restoredNested = await readFile(join(req.cwd, 'crates/core/src/deep/nested/helper.rs'), 'utf-8');
          return { json: { status: 'completed', summary: 'resumed', taskId: req.taskId, } };
        }
        if (req.role === 'auditor') {
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const resumed = await rt2.resume({ until: 'unit:core' });
    expect(resumed.status).toBe('stopped');
    expect(restoredNested).toContain('NESTED_PARTIAL_ATTEMPT');
  });

  it('Issue 1b & 5: multi-shard re-audit falls back when frozen finding references a directory/missing file, and Wide-Unit Step B applies leaf wiringDelta + leaf apiChangeRequest', async () => {
    const root = await makeTempDir('issue1b-5-multishard-wide');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    for (const f of ['m1', 'm2', 'm3']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int ${f}_fn(int x) { return core_fn(x); }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'issue1b-5-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
      },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
    });

    let m1Attempts = 0;
    let wideAuditSweeps = 0;
    let reauditRanOnMissingPath = false;
    let stepCSawWiredLib = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i1b5',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
        { path: 'src/m1.c', symbol: 'm1_fn', lines: 400, calls: ['core_fn'] },
        { path: 'src/m2.c', symbol: 'm2_fn', lines: 400, calls: ['core_fn'] },
        { path: 'src/m3.c', symbol: 'm3_fn', lines: 400, calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/m1.c', 'src/m2.c', 'src/m3.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'core', taskId: req.taskId, } };
          }
          if (req.taskId === 'spine:wide') {
            // Create 7 extra files so wide unit triggers multi-shard auditing (> 6 files)!
            await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
            for (let i = 1; i <= 5; i++) {
              await writeTargetFile(req.cwd, `crates/wide/src/extra_${i}.rs`, `pub const E${i}: i32 = ${i};\n`);
            }
            return { json: { status: 'completed', summary: 'spine', taskId: req.taskId, } };
          }
          if (req.taskId === 'integrate:wide') {
            const libTxt = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
            stepCSawWiredLib = libTxt.includes('pub mod m2;');
            return { json: { status: 'completed', summary: 'integrated', taskId: req.taskId, } };
          }
          const stem = req.prompt.includes('src/m1.c') ? 'm1' : req.prompt.includes('src/m2.c') ? 'm2' : 'm3';
          if (stem === 'm1') {
            m1Attempts += 1;
            if (m1Attempts === 1) {
              // Issue 5: leaf task requests upstream API evolution via leaf-aware onUnitRebased!
              return {
                json: {
                  status: 'failed',
                  summary: 'leaf needs core helper',
                  taskId: req.taskId,
                  apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'm1 needs helper', proposedApi: 'pub fn leaf_helper() -> i32' },
                },
              };
            }
          }
          const rel = `crates/wide/src/${stem}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return {
            json: {
              status: 'completed',
              summary: stem,
              taskId: req.taskId,
              ...(stem === 'm2' ? { wiringDelta: { modules: ['m2'] } } : {}),
            },
          };
        }
        if (req.role === 'resolver') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\npub fn leaf_helper() -> i32 { 1 }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'evolved core', resolvedFindingIds: [], unresolvedFindingIds: [], } };
          }
          await writeTargetFile(req.cwd, 'crates/wide/src/m1.rs', '// resolved\npub fn m1_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'fixed wide', resolvedFindingIds: ['parity:crates/wide/src/renamed_ghost.rs:bug'], unresolvedFindingIds: [], } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'core') {
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
          }
          wideAuditSweeps += 1;
          if (req.prompt.includes('Frozen Queue F_0')) {
            reauditRanOnMissingPath = true;
            return { json: { status: 'completed', summary: 'verified resolved', outputFiles: [], coverage: { checkedFiles: ['crates/wide/src/m1.rs'], checkedSymbols: ['m1_fn'] }, findings: [], verdicts: [{ findingId: 'parity:crates/wide/src/renamed_ghost.rs:bug', status: 'confirmed-fixed', evidence: 'verified crates/wide/src/m1.rs' }] } };
          }
          if (wideAuditSweeps === 1) {
            // Finding references a deleted/renamed file path absent from shard.files -> multi-shard fallback MUST still re-audit!
            return {
              json: {
                status: 'completed',
                summary: 'finding on deleted/renamed path',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/wide/src/m1.rs'], checkedSymbols: ['m1_fn'] },
                findings: [{ id: 'parity:crates/wide/src/renamed_ghost.rs:bug', severity: 'major', category: 'parity', message: 'missing check', filePath: 'crates/wide/src/renamed_ghost.rs', repairPaths: ['crates/wide/src/renamed_ghost.rs', 'crates/wide/src/m1.rs'] }],
              },
            };
          }
          return { json: { status: 'completed', summary: 'shard ok', outputFiles: [], coverage: { checkedFiles: ['crates/wide/src/m2.rs'], checkedSymbols: ['m2_fn'] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');
    expect(stepCSawWiredLib).toBe(true);
    expect(reauditRanOnMissingPath).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.unitVersion).toBe(2);
  });

  it.each(['fixed', 'omitted', 'unrelated', 'foreign'])('preserves task edits and enforces Frozen Queue F_0: %s verdict', async mode => {
    const root = await makeTempDir('stage3-task-retry-f0');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage3-task-f0-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
      verification: { sampleRate: 1, maxTaskRetries: 2 },
    });

    let implAttempt = 0;
    let attempt2SawPriorFile = false;
    let attempt2PromptHadPriorDiff = false;
    let taskAuditCalls = 0;
    let reauditSawFrozenQueue = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-task-retry-f0',
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      backend: new MockAdapter(),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '1 unit',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          implAttempt += 1;
          const filePath = join(req.cwd, 'crates/core/src/core.rs');
          if (implAttempt === 1) {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// ATTEMPT_1_MARKER\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          } else {
            const existing = await readFile(filePath, 'utf-8').catch(() => '');
            attempt2SawPriorFile = existing.includes('ATTEMPT_1_MARKER');
            attempt2PromptHadPriorDiff = req.prompt.includes('+// ATTEMPT_1_MARKER');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', `${existing.replace('x }', 'x + 1 }')}`);
          }
          return {
            json: {
              status: 'completed',
              summary: `impl attempt ${implAttempt}`,
              taskId: req.taskId,
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.taskId) {
            taskAuditCalls += 1;
            if (taskAuditCalls === 1) {
              return {
                json: {
                  status: 'completed',
                  summary: 'initial task audit found 1 parity bug',
                  outputFiles: [],
                  coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                  findings: [
                    {
                      id: 'parity:crates/core/src/core.rs:core_fn',
                      severity: 'critical',
                      category: 'parity',
                      message: 'core_fn must return x + 1',
                      filePath: 'crates/core/src/core.rs',
                      repairPaths: ['crates/core/src/core.rs'],
                    },
                  ],
                },
              };
            }
            reauditSawFrozenQueue = req.prompt.includes('Prior Task Audit Findings (Frozen Queue F_0)');
            // F_0 finding is resolved, but auditor tries to move goalposts with an unlinked brand-new finding
            const fixed = {
              findingId: 'parity:crates/core/src/core.rs:core_fn', status: 'confirmed-fixed', evidence: 'crates/core/src/core.rs returns x + 1',
            };
            const verdicts = taskAuditCalls > 2 || mode === 'fixed' ? [fixed]
              : mode === 'omitted' ? []
                : mode === 'foreign' ? [fixed, { ...fixed, findingId: 'not-assigned' }]
                  : [{ ...fixed, evidence: 'crates/core/src/lib.rs was checked' }];
            return {
              json: {
                status: 'completed',
                summary: 'F_0 fixed, attempting unlinked new finding',
                verdicts,
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/core.rs', 'crates/core/src/lib.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  {
                    id: 'parity:crates/core/src/core.rs:brand_new_unlinked',
                    severity: 'minor',
                    category: 'parity',
                    message: 'Unlinked brand-new nitpick not in F_0 and with no causedByChange',
                    filePath: 'crates/core/src/core.rs',
                    repairPaths: ['crates/core/src/core.rs'],
                  },
                ],
              },
            };
          }
          // Unit gate audit
          return {
            json: {
              status: 'completed',
              summary: 'unit audit ok',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(implAttempt).toBe(mode === 'fixed' ? 2 : 3);
    expect(attempt2SawPriorFile).toBe(true);
    expect(attempt2PromptHadPriorDiff).toBe(true);
    expect(taskAuditCalls).toBe(implAttempt);
    expect(reauditSawFrozenQueue).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.status).toBe('certified');
  });

  it('Task-level audit bounds contested LLM findings at maxAuditRounds when deterministic gates pass and retires task-deferred debt once Unit Gate certifies', async () => {
    const root = await makeTempDir('task-audit-bound-defer');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'task-audit-bound-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir },
      verification: { sampleRate: 1, maxTaskRetries: 4, maxAuditRounds: 1 },
    });

    let implCalls = 0;
    let taskAuditCalls = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-task-audit-bound',
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      backend: new MockAdapter(),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '1 unit',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          implCalls += 1;
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', `// att ${implCalls}\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { json: { status: 'completed', summary: 'core', taskId: req.taskId, } };
        }
        if (req.role === 'auditor') {
          if (req.taskId) {
            taskAuditCalls += 1;
            return {
              json: {
                status: 'completed',
                summary: 'contested obscure edge case',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  {
                    id: 'parity:crates/core/src/core.rs:obscure_edge',
                    severity: 'critical',
                    category: 'parity',
                    message: 'Contested static edge case',
                    filePath: 'crates/core/src/core.rs',
                    repairPaths: ['crates/core/src/core.rs'],
                    ...(taskAuditCalls > 1 ? { causedByChange: { filePath: 'crates/core/src/core.rs' } } : {}),
                  },
                ],
              },
            };
          }
          // Unit gate passes
          return { json: { status: 'completed', summary: 'unit ok', outputFiles: [], coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    // Bounded at Sweep 1 + maxAuditRounds (1) = 2 attempts, NOT exhausting all 5 attempts!
    expect(implCalls).toBe(2);
    expect(taskAuditCalls).toBe(2);

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const debt = ledger.listObligations({ unitId: 'core' }).filter((o) => o.kind === 'audit-debt');
      expect(debt.length).toBeGreaterThanOrEqual(1);
      // Clean Unit Gate certification discharges the task-deferred audit-debt so Stage 4 closure stays clean
      expect(debt.every((o) => o.status === 'discharged')).toBe(true);
    } finally {
      ledger.close();
    }
  });
});
