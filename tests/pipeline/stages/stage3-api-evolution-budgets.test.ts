import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox, createStage3Harness, passingTaskAudit, writeTargetFile } from '../../helpers/stage3-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-api-evolution-budgets');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: API Evolution Budgets, Constraints & Edit Preservation', () => {
  it.concurrent('rejects Step B unmerged-leaf self-reference apiChangeRequest at $0, injects sourceSpans into task-audit, and freezes frozenTaskAuditQueue once', async () => {
    const root = await makeTempDir('stepb-selfref-and-freeze-f0');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), '/* a.c */\nint fn_a(int x) { return x + 42; }\n' + '\n'.repeat(400));
    await writeFile(join(sourceDir, 'src/b.c'), '/* b.c */\nint fn_b(int x) { return x + 7; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), '/* c.c */\nint fn_c(int x) { return x + 9; }\n');

    const spec = parseMigrationSpec({
      projectName: 'selfref-freeze-f0',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 4, maxAuditRounds: 2 },
      agents: { runtime: 'replay' },
      pipeline: { stateDir, coalesceSmallTasks: false, wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 }, confinement: { enabled: false } },
    });

    let leafACalls = 0;
    let leafAAudits = 0;
    let resolverCalls = 0;
    let sawSourceSnippetInAudit = false;
    let secondAuditPromptSawOriginalF0Only = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-selfref-freeze-f0',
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
            units: [{ id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'resolver') {
          resolverCalls += 1;
          return { status: 'completed', summary: 'unexpected resolver', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] };
        }
        if (req.role === 'implementer') {
          if (req.taskId === 'spine:wide') {
            await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub struct Spine;\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: ['crates/wide/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.taskId === 'integrate:wide') {
            await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod a; pub mod b; pub mod c;\npub struct Spine;\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'int', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: ['crates/wide/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.prompt.includes('src/a.c')) {
            leafACalls += 1;
            if (leafACalls === 1) {
              // Invalid Step B request asking spine to wire its own unmerged file a.rs -> must be rejected at $0!
              return {
                status: 'needs-review',
                summary: 'ask spine to wire a.rs',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: {
                  targetUnit: 'wide',
                  kind: 'additive',
                  reason: 'Please wire crates/wide/src/a.rs into lib.rs',
                  proposedApi: 'pub mod a;',
                  referencedTargetPaths: ['crates/wide/src/a.rs'],
                },
              };
            }
            await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', `pub fn fn_a(x: i32) -> i32 { x + ${leafACalls === 2 ? 1 : 42} }\n#[test] fn ta() {}\n`);
            return { status: 'completed', summary: 'a impl', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
          }
          const stem = req.prompt.includes('src/b.c') ? 'b' : 'c';
          await writeTargetFile(req.cwd, `crates/wide/src/${stem}.rs`, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
          return { status: 'completed', summary: `${stem} impl`, taskId: req.taskId, implementedFiles: [`crates/wide/src/${stem}.rs`], testFiles: [`crates/wide/src/${stem}.rs`], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          if (req.taskId && req.taskId !== 'spine:wide' && req.taskId !== 'integrate:wide' && req.prompt.includes('src/a.c')) {
            leafAAudits += 1;
            if (req.prompt.includes('return x + 42')) sawSourceSnippetInAudit = true;
            if (leafAAudits === 1) {
              return {
                status: 'completed',
                summary: 'fail sweep 1',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/wide/src/a.rs'], checkedSymbols: ['fn_a'] },
                findings: [{ id: 'parity:a:f0_bug', severity: 'critical', category: 'parity', message: 'wrong offset', filePath: 'crates/wide/src/a.rs', repairPaths: ['crates/wide/src/a.rs'], line: 1 }],
              };
            }
            if (leafAAudits === 2) {
              // Emit a causally linked regression while leaving f0_bug resolved; F_0 must remain frozen on attempt 3
              return {
                status: 'completed',
                summary: 'fail sweep 2 with new causal finding',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/wide/src/a.rs'], checkedSymbols: ['fn_a'] },
                findings: [{ id: 'parity:a:r2_new', severity: 'major', category: 'parity', message: 'r2 regression', filePath: 'crates/wide/src/a.rs', repairPaths: ['crates/wide/src/a.rs'], line: 1, causedByChange: { filePath: 'crates/wide/src/a.rs' } }],
              };
            }
            secondAuditPromptSawOriginalF0Only =
              req.prompt.includes('parity:a:f0_bug') && !req.prompt.includes('parity:a:r2_new');
            return {
              status: 'completed',
              summary: 'pass',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/wide/src/a.rs'], checkedSymbols: ['fn_a'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['Spine'] }, findings: [] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');
    expect(resolverCalls).toBe(0);
    expect(leafAAudits).toBe(3);
    expect(sawSourceSnippetInAudit).toBe(true);
    expect(secondAuditPromptSawOriginalF0Only).toBe(true);
  });

  it.concurrent('ApiEvolutionBudget scales ceiling by fan-in, preserves exact targetUnit case & internal whitespace, isolates per-caller stalls, and enforces shared unit ceiling', async () => {
    const {
      ApiEvolutionBudget,
      computeUnitApiEvolutionCeiling,
    } = await import('../../../src/pipeline/index.js');

    expect(computeUnitApiEvolutionCeiling({ dependsOn: [] })).toBe(8);
    expect(computeUnitApiEvolutionCeiling({ dependsOn: ['a', 'b'] })).toBe(8);
    expect(computeUnitApiEvolutionCeiling({ dependsOn: ['a', 'b', 'c', 'd', 'e'] })).toBe(10);
    expect(computeUnitApiEvolutionCeiling({ dependsOn: ['a'] }, 4)).toBe(4);

    const budget = new ApiEvolutionBudget('app', 10);
    // Allows > 3 distinct evolutions when they succeed
    for (let i = 1; i <= 4; i++) {
      expect(budget.tryAcquire({ targetUnit: 'core', proposedApi: `pub fn f${i}() -> i32` }, 'task-1').allowed).toBe(true);
      budget.recordOutcome(true, 'task-1');
    }
    expect(budget.count).toBe(4);

    // Rejects conservative duplicate (leading/trailing whitespace & CRLF normalized)
    const dup = budget.tryAcquire({ targetUnit: ' core ', proposedApi: '  pub fn f2() -> i32\r\n' }, 'task-1');
    expect(dup.allowed).toBe(false);
    expect(dup.reason).toContain('Duplicate API evolution request');

    // Preserves case-sensitive targetUnit IDs and internal whitespace inside API strings/literals
    expect(budget.tryAcquire({ targetUnit: 'Core', proposedApi: 'pub fn f2() -> i32' }, 'task-1').allowed).toBe(true);
    budget.recordOutcome(true, 'task-1');
    expect(budget.tryAcquire({ targetUnit: 'core', proposedApi: 'pub const SEP: &str = "a  b";' }, 'task-1').allowed).toBe(true);
    budget.recordOutcome(true, 'task-1');
    expect(budget.tryAcquire({ targetUnit: 'core', proposedApi: 'pub const SEP: &str = "a b";' }, 'task-1').allowed).toBe(true);
    budget.recordOutcome(true, 'task-1');

    // Stops caller `leaf-a` on 2 consecutive unmerged failures without stalling sibling `leaf-b`
    expect(budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn fail1()' }, 'leaf-a').allowed).toBe(true);
    budget.recordOutcome(false, 'leaf-a');
    expect(budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn fail2()' }, 'leaf-a').allowed).toBe(true);
    budget.recordOutcome(false, 'leaf-a');
    expect(budget.isExhaustedOrStalled('leaf-a')).toBe(true);
    expect(budget.isExhaustedOrStalled('leaf-b')).toBe(false);
    const stalled = budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn fail3()' }, 'leaf-a');
    expect(stalled.allowed).toBe(false);
    expect(stalled.reason).toContain('stalled');

    // Sibling `leaf-b` still succeeds until shared unit ceiling (10) is reached
    expect(budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn leaf_b_ok()' }, 'leaf-b').allowed).toBe(true);
    budget.recordOutcome(true, 'leaf-b');
    expect(budget.count).toBe(10);
    const limited = budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn over_limit()' }, 'unit-gate');
    expect(limited.allowed).toBe(false);
    expect(limited.reason).toContain('API evolution limit reached');
  });

  it.concurrent('allows >3 distinct Unit Gate API evolutions across upstream units, surfaces constraints on duplicate/stall, injects integrator/boundary guidance, runs unitBoundaryCheck, and blocks structural audit debt', async () => {
    const root = await makeTempDir('part1-unit-gate-evo-and-structural');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/vfs.c'), 'int vfs_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/capi.c'), 'int capi_fn(int x) { return core_fn(x) + vfs_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'part1-unit-gate',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
          unitBoundaryCheck: 'mock-boundary-check --unit {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 2 },
    });

    const units = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'vfs', name: 'VFS', targetPath: 'crates/vfs', sourceFiles: ['src/vfs.c'], dependsOn: [] },
      {
        id: 'capi',
        name: 'Public CAPI',
        targetPath: 'crates/capi',
        sourceFiles: ['src/capi.c'],
        dependsOn: ['core', 'vfs'],
        isPublicBoundary: true,
      },
    ];

    let implSawStructuralGuidance = false;
    let auditorSawStructuralGuidance = false;
    let resolverSawApiEvoConstraint = false;
    let capiAuditSweep = 0;
    let capiResolverCalls = 0;
    const evolvedApis: string[] = [];
    const boundaryCheckCommands: Array<{ cmd: string; unitId?: string; unitPkg?: string; unitPath?: string }> = [];

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-part1-evo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/vfs.c', symbol: 'vfs_fn' },
        { path: 'src/capi.c', symbol: 'capi_fn', calls: ['core_fn', 'vfs_fn'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '3 units with public integrator',
              outputFiles: [],
              units,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (
              uid === 'capi'
              && req.prompt.includes('Structural Wiring & Public Boundary Contract')
              && req.prompt.includes('unwired-integration')
              && req.prompt.includes('missing-export')
            ) {
              implSawStructuralGuidance = true;
            }
            const rel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return {
              status: 'completed',
              summary: `impl ${uid}`,
              taskId: req.taskId,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
            };
          }
          if (req.role === 'auditor') {
            if (req.unitId === 'capi') {
              if (
                req.prompt.includes('Structural Wiring & Public Boundary Contract')
                && req.prompt.includes('unwired-integration')
                && req.prompt.includes('missing-export')
              ) {
                auditorSawStructuralGuidance = true;
              }
              if (req.prompt.includes('Unit Gate Scope')) {
                capiAuditSweep += 1;
                if (capiAuditSweep === 1) {
                  return {
                    status: 'completed',
                    summary: 'needs upstream APIs',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/capi/src/capi.rs'], checkedSymbols: ['capi_fn'] },
                    findings: [
                      {
                        id: 'parity:crates/capi/src/capi.rs:capi_fn',
                        severity: 'major',
                        category: 'parity',
                        message: 'needs 4 upstream helpers across core and vfs',
                        filePath: 'crates/capi/src/capi.rs',
                        repairPaths: ['crates/capi/src/capi.rs'],
                      },
                    ],
                    // 1st evolution from Sweep 1 auditor
                    apiChangeRequest: {
                      targetUnit: 'core',
                      kind: 'additive',
                      reason: 'need core_h1',
                      proposedApi: 'pub fn core_h1() -> i32',
                    },
                  };
                }
              }
            }
            return {
              status: 'completed',
              summary: 'clean audit',
              outputFiles: [],
              passed: true,
              coverage: {
                checkedFiles: [`crates/${req.unitId ?? 'core'}/src/${req.unitId ?? 'core'}.rs`],
                checkedSymbols: [`${req.unitId ?? 'core'}_fn`],
              },
              findings: [],
            };
          }
          if (req.role === 'resolver') {
            // Upstream maintainer invocations during ApiEvolutionCoordinator
            if (req.unitId === 'core' || req.unitId === 'vfs') {
              const apiMatch = /pub fn (\w+)\(\) -> i32/.exec(req.prompt);
              const fnName = apiMatch?.[1] ?? `evo_${evolvedApis.length + 1}`;
              evolvedApis.push(`${req.unitId}:${fnName}`);
              const rel = `crates/${req.unitId}/src/${req.unitId}.rs`;
              const prev = await readFile(join(req.cwd, rel), 'utf-8').catch(() => '');
              await writeTargetFile(req.cwd, rel, `${prev}\npub fn ${fnName}() -> i32 { 1 }\n`);
              return {
                status: 'completed',
                summary: `evolved ${req.unitId} with ${fnName}`,
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: [rel],
              };
            }
            // Unit Gate audit resolver on `capi`: request 3 more distinct evolutions (total 4 > old cap 3!),
            // then a duplicate request (must warn + surface API Evolution Constraints instead of silently dropping!),
            // then land the fix!
            capiResolverCalls += 1;
            if (req.prompt.includes('API Evolution Constraints') && req.prompt.includes('Duplicate API evolution request')) {
              resolverSawApiEvoConstraint = true;
            }
            if (capiResolverCalls === 1) {
              return {
                status: 'needs-review',
                summary: 'evo 2',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'need core_h2', proposedApi: 'pub fn core_h2() -> i32' },
              };
            }
            if (capiResolverCalls === 2) {
              return {
                status: 'needs-review',
                summary: 'evo 3',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'vfs', kind: 'additive', reason: 'need vfs_h1', proposedApi: 'pub fn vfs_h1() -> i32' },
              };
            }
            if (capiResolverCalls === 3) {
              return {
                status: 'needs-review',
                summary: 'evo 4 (> old hardcoded cap 3!)',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'vfs', kind: 'additive', reason: 'need vfs_h2', proposedApi: 'pub fn vfs_h2() -> i32' },
              };
            }
            if (capiResolverCalls === 4) {
              // Duplicate request: rejected by ApiEvolutionBudget without calling upstream maintainer again!
              return {
                status: 'needs-review',
                summary: 'duplicate evo',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'vfs', kind: 'additive', reason: 'retry duplicate', proposedApi: '  pub fn vfs_h2() -> i32\r\n' },
              };
            }
            await writeTargetFile(
              req.cwd,
              'crates/capi/src/capi.rs',
              '// RESOLVED_WITH_4_EVOS\npub fn capi_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n',
            );
            return {
              status: 'completed',
              summary: 'resolved capi using evolved upstream APIs',
              resolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/capi/src/capi.rs'],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-boundary-check')) {
            boundaryCheckCommands.push({
              cmd: req.command,
              unitId: req.env?.['AAMF_UNIT_ID'],
              unitPkg: req.env?.['AAMF_UNIT_PACKAGE'],
              unitPath: req.env?.['AAMF_UNIT_PATH'],
            });
            return { exitCode: 0, stdout: 'boundary exports verified\n', stderr: '', durationMs: 1, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:capi' });
    expect(res.status).toBe('stopped');
    expect(implSawStructuralGuidance).toBe(true);
    expect(auditorSawStructuralGuidance).toBe(true);
    expect(evolvedApis).toEqual(['core:core_h1', 'core:core_h2', 'vfs:vfs_h1', 'vfs:vfs_h2']);
    expect(resolverSawApiEvoConstraint).toBe(true);
    // unitBoundaryCheck ran ONLY on the public-boundary unit `capi`, with `{unit}` expanded and env vars set
    expect(boundaryCheckCommands.length).toBeGreaterThanOrEqual(1);
    expect(boundaryCheckCommands.every((c) => c.unitId === 'capi' && c.unitPath === 'crates/capi' && c.cmd.includes('--unit capi'))).toBe(true);

    // Sub-case B: Persistent `unwired-integration` / `missing-export` audit debt MUST block (never age out into provisional)
    const rootB = await makeTempDir('part1-structural-block');
    const sourceDirB = join(rootB, 'source');
    const targetDirB = join(rootB, 'target');
    const stateDirB = join(rootB, 'state');
    await mkdir(join(sourceDirB, 'src'), { recursive: true });
    await writeFile(join(sourceDirB, 'src/capi.c'), 'int capi_open(void) { return 0; }\n');

    const specB = parseMigrationSpec({
      projectName: 'part1-structural-block',
      source: { path: sourceDirB, language: 'c' },
      target: {
        outputPath: targetDirB,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: stateDirB, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    const rtB = new AamfRuntime(specB, {
      ...fakeWs.runtimeOptions,
      runId: 'run-structural-block',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDirB, [{ path: 'src/capi.c', symbol: 'capi_open' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'boundary unit',
            outputFiles: [],
            units: [{ id: 'capi', name: 'CAPI', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: [], isPublicBoundary: true }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, 'crates/capi/src/capi.rs', 'pub fn capi_open() -> i32 { 0 }\n#[test] fn t() {}\n');
          return { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/capi/src/capi.rs'], testFiles: ['crates/capi/src/capi.rs'], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'missing exports',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/capi/src/capi.rs'], checkedSymbols: ['capi_open'] },
            findings: [
              {
                id: 'missing-export:crates/capi/src/capi.rs:capi_open',
                severity: 'critical',
                category: 'missing-export',
                message: 'Declared public ABI export capi_open is not exported',
                filePath: 'crates/capi/src/capi.rs',
                repairPaths: ['crates/capi/src/capi.rs'],
              },
            ],
          };
        }
        if (req.role === 'resolver') {
          await writeTargetFile(req.cwd, 'crates/capi/src/capi.rs', '// still missing export\npub fn capi_open() -> i32 { 0 }\n#[test] fn t() {}\n');
          return { status: 'completed', summary: 'attempted fix', resolvedFindingIds: [], unresolvedFindingIds: ['missing-export:crates/capi/src/capi.rs:capi_open'], modifiedFiles: ['crates/capi/src/capi.rs'] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    await expect(rtB.run({ until: 'unit:capi' })).rejects.toThrow(
      /blocked on structural completeness audit finding\(s\)/,
    );
    const ledgerB = new RunLedger(join(stateDirB, 'run.db'));
    try {
      expect(ledgerB.getUnit('capi')?.status).toBe('blocked');
    } finally {
      ledgerB.close();
    }
  });

  it.concurrent('preserves compiling resolver edits across accepted/rejected apiChangeRequest, enforces shared per-unit ceiling, and delivers constraints via immediate bounded retry on final audit round', async () => {
    // Case A: maxApiEvolutionsPerUnit=2 shared across implementer (1) + Unit Gate audit resolver (1);
    // - Audit resolver call 1 writes compiling partial edit + accepted apiChangeRequest -> rebased & preserved!
    // - Audit resolver call 2 writes compiling final edit + rejected (limit=2) apiChangeRequest -> preserved & landed!
    {
      const root = await makeTempDir('stage3-preserve-edits-and-shared-budget');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
      await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

      const spec = parseMigrationSpec({
        projectName: 'preserve-edits-shared-budget',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
        },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
        verification: {
          auditMode: 'risk-gated',
          sampleRate: 0,
          maxAuditRounds: 1,
          maxApiEvolutionsPerUnit: 2,
        },
      });

      const units = [
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
      ];

      let appImplAttempts = 0;
      let appAuditSweeps = 0;
      let appResolverCalls = 0;
      let sawPreservedPartialAfterRebase = false;
      const upstreamEvos: string[] = [];

      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-preserve-edits',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [
          { path: 'src/core.c', symbol: 'core_fn' },
          { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
        ]),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return { status: 'completed', summary: '2 units', outputFiles: [], units, patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [] };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (uid === 'app') {
              appImplAttempts += 1;
              if (appImplAttempts === 1) {
                // Uses 1/2 of shared unit ceiling
                return {
                  status: 'needs-review',
                  summary: 'need core_v1',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'need v1', proposedApi: 'pub fn core_v1() -> i32' },
                };
              }
            }
            const rel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return { status: 'completed', summary: `impl ${uid}`, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            if (req.taskId) return passingTaskAudit;
            if (req.unitId === 'app' && req.prompt.includes('Unit Gate Scope')
              && !req.prompt.includes('Cross-Task Integration & Seam Audit')) {
              appAuditSweeps += 1;
              if (appAuditSweeps === 1) {
                return {
                  status: 'completed',
                  summary: 'needs fix',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                  findings: [{ id: 'parity:crates/app/src/app.rs:app_fn', severity: 'major', category: 'parity', message: 'needs parity fix', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
                };
              }
            }
            return {
              status: 'completed',
              summary: 'clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${req.unitId ?? 'core'}/src/${req.unitId ?? 'core'}.rs`], checkedSymbols: [`${req.unitId ?? 'core'}_fn`] },
              findings: [],
            };
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'core') {
              const fnName = /pub fn (\w+)\(\) -> i32/.exec(req.prompt)?.[1] ?? `e${upstreamEvos.length + 1}`;
              upstreamEvos.push(fnName);
              const rel = 'crates/core/src/core.rs';
              const prev = await readFile(join(req.cwd, rel), 'utf-8').catch(() => '');
              await writeTargetFile(req.cwd, rel, `${prev}\npub fn ${fnName}() -> i32 { 1 }\n`);
              return { status: 'completed', summary: `evolved ${fnName}`, resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [rel] };
            }
            appResolverCalls += 1;
            const appFile = join(req.cwd, 'crates/app/src/app.rs');
            if (appResolverCalls === 1) {
              // Writes compiling partial edit AND emits accepted apiChangeRequest (2/2 of unit ceiling)
              await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// PRESERVED_ACROSS_REBASE\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return {
                status: 'needs-review',
                summary: 'partial edit + evo 2',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
                modifiedFiles: ['crates/app/src/app.rs'],
                apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'need v2', proposedApi: 'pub fn core_v2() -> i32' },
              };
            }
            // Call 2: verify Call 1's compiling edit survived the rebase, then write final compiling edit
            // AND emit a 3rd apiChangeRequest (exceeding shared unit ceiling 2 -> rejected, but valid edits MUST be preserved!)
            const existing = await readFile(appFile, 'utf-8');
            if (existing.includes('PRESERVED_ACROSS_REBASE')) {
              sawPreservedPartialAfterRebase = true;
            }
            await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// PRESERVED_ACROSS_REBASE\n// PRESERVED_ON_REJECTED_EVO\npub fn app_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() {}\n');
            return {
              status: 'completed',
              summary: 'fixed locally while also requesting extra evo',
              resolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/app/src/app.rs'],
              apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'over shared ceiling', proposedApi: 'pub fn core_v3() -> i32' },
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'unit:app' });
      expect(res.status).toBe('stopped');
      // Shared unit ceiling of 2 enforced across implementer (core_v1) + Unit Gate (core_v2); core_v3 blocked!
      expect(upstreamEvos).toEqual(['core_v1', 'core_v2']);
      expect(sawPreservedPartialAfterRebase).toBe(true);
      expect(appResolverCalls).toBe(2);
      const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-preserve-edits' });
      const tipTree = await gitRepo.getCommitTree(await gitRepo.getTipCommit());
      const tipEntries = await gitRepo.readTreeEntries(tipTree);
      const finalApp = await gitRepo.readBlob(tipEntries.get('crates/app/src/app.rs')!.oid);
      expect(finalApp).toContain('PRESERVED_ACROSS_REBASE');
      expect(finalApp).toContain('PRESERVED_ON_REJECTED_EVO');
    }

    // Case B: Final audit round (maxAuditRounds=1) with rejected apiChangeRequest and NO edits ->
    // MUST immediately perform 1 bounded retry delivering `API Evolution Constraints`!
    {
      const root = await makeTempDir('stage3-final-round-constraint-retry');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
      await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

      const spec = parseMigrationSpec({
        projectName: 'final-round-retry',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
        },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
        verification: {
          auditMode: 'risk-gated',
          sampleRate: 0,
          maxAuditRounds: 1,
          maxApiEvolutionsPerUnit: 1,
        },
      });

      const units = [
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
      ];

      let appAuditSweeps = 0;
      let appResolverCalls = 0;
      let sawConstraintOnFinalRoundRetry = false;

      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-final-round-retry',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [
          { path: 'src/core.c', symbol: 'core_fn' },
          { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
        ]),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return { status: 'completed', summary: '2 units', outputFiles: [], units, patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [] };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            const rel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return { status: 'completed', summary: `impl ${uid}`, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            if (req.taskId) return passingTaskAudit;
            if (req.unitId === 'app' && req.prompt.includes('Unit Gate Scope')
              && !req.prompt.includes('Cross-Task Integration & Seam Audit')) {
              appAuditSweeps += 1;
              if (appAuditSweeps === 1) {
                return {
                  status: 'completed',
                  summary: 'needs fix',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                  findings: [{ id: 'parity:crates/app/src/app.rs:app_fn', severity: 'major', category: 'parity', message: 'needs fix', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
                  // Consumes the 1/1 unit evolution budget in Sweep 1
                  apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'initial', proposedApi: 'pub fn core_init() -> i32' },
                };
              }
            }
            return {
              status: 'completed',
              summary: 'clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${req.unitId ?? 'core'}/src/${req.unitId ?? 'core'}.rs`], checkedSymbols: [`${req.unitId ?? 'core'}_fn`] },
              findings: [],
            };
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'core') {
              const rel = 'crates/core/src/core.rs';
              const prev = await readFile(join(req.cwd, rel), 'utf-8').catch(() => '');
              await writeTargetFile(req.cwd, rel, `${prev}\npub fn core_init() -> i32 { 1 }\n`);
              return { status: 'completed', summary: 'evolved', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [rel] };
            }
            appResolverCalls += 1;
            if (appResolverCalls === 1) {
              // Budget exhausted (1/1) and zero edits -> MUST trigger 1 immediate bounded retry even though maxAuditRounds=1!
              return {
                status: 'needs-review',
                summary: 'wants another evo',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'extra', proposedApi: 'pub fn core_extra() -> i32' },
              };
            }
            if (req.prompt.includes('API Evolution Constraints') && req.prompt.includes('API evolution limit reached')) {
              sawConstraintOnFinalRoundRetry = true;
            }
            await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// FIXED_ON_IMMEDIATE_RETRY\npub fn app_fn(x: i32) -> i32 { x + 2 }\n#[test] fn t() {}\n');
            return {
              status: 'completed',
              summary: 'resolved locally on immediate constraint retry',
              resolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/app/src/app.rs'],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'unit:app' });
      expect(res.status).toBe('stopped');
      expect(sawConstraintOnFinalRoundRetry).toBe(true);
      expect(appResolverCalls).toBe(2);
      expect(appAuditSweeps).toBe(2);
    }
  });
});
