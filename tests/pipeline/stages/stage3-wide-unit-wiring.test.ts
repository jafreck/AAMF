import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMigrationSpec, type GateFinding, type GateResult } from '../../../src/spec/index.js';
import { matchesBaselineFailure } from '../../../src/pipeline/stages/stage3/task-wiring.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { resolveTargetLanguagePack } from '../../../src/languages/index.js';
import { AamfRuntime, sanitizeStepBLeafWiringDelta } from '../../../src/pipeline/index.js';
import { MockAdapter, createFakeSourceIndex, createMockSandbox, createStage3Harness, passingTaskAudit, structuredGateFailure, writeTargetFile } from '../../helpers/stage3-harness.js';
import { replayDependencyGraphCommand, replayWorkspaceDependencyGraph } from '../../helpers/dependency-graphs.js';
import { replaySourcePolicy, replaySourcePolicyCommand } from '../../helpers/source-policy.js';

const { fakeWs, makeTempDir, cleanup } = createStage3Harness('stage3-wide-unit-wiring');

afterAll(async () => {
  await cleanup();
});

describe('Stage 3: Wide-Unit Step B Temporary Wiring & Base-Tree Probes', () => {
  it.concurrent('temporarily wires already-merged sibling leaf modules and prior wiringDeltas during Wide-Unit Step B leaf verification', async () => {
    const root = await makeTempDir('wide-unit-sibling-wiring');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int fn_c(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/d.c'), 'int fn_d(int x) { return fn_a(x) + fn_b(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'wide-sibling-wiring',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-unit-build',
          unitTest: 'mock-test',
        },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      policy: {
        allowExternalDependencies: true,
        allowedDependencies: ['memchr'],
      },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    let leafDSawSiblingModulesInBuild = false;
    let leafDSawPriorManifestDepInBuild = false;
    let leafDSawStrippedExportAbsent = false;
    let leafDSawWiringPolicyPrompt = false;
    let leafDSawCleanLibOnRetry = false;
    let leafDAttempts = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wide-sibling-wiring',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
        { path: 'src/d.c', symbol: 'fn_d', lines: 400, calls: ['fn_a', 'fn_b'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide unit with dependent leaf d',
              outputFiles: [],
              units: [
                {
                  id: 'engine',
                  name: 'Engine',
                  targetPath: 'crates/engine',
                  sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c'],
                  dependsOn: [],
                },
              ],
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
              return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/d.c')) {
              leafDAttempts += 1;
              if (req.prompt.includes('Wide-Unit Leaf Wiring Policy')) {
                leafDSawWiringPolicyPrompt = true;
              }
              if (leafDAttempts === 2) {
                // With Step B pre-wiring before implementer launch, lib.rs is pre-wired with
                // both this leaf's module and already-merged sibling modules so the implementer
                // can run unit build/test/lint directly, while the persisted WIP tree stays pure.
                const libBeforeRetry = await readFile(join(req.cwd, 'crates/engine/src/lib.rs'), 'utf-8');
                leafDSawCleanLibOnRetry =
                  libBeforeRetry.includes('pub mod d;')
                  && libBeforeRetry.includes('pub mod a;')
                  && libBeforeRetry.includes('pub mod b;');
              }
              await writeTargetFile(
                req.cwd,
                'crates/engine/src/d.rs',
                'pub fn fn_d(x: i32) -> i32 { crate::a::fn_a(x) + crate::b::fn_b(x) }\n#[test] fn td() {}\n',
              );
              // Intentionally omit wiringDelta on leaf d to prove host temp wiring includes sibling a/b/c!
              return {
                status: 'completed',
                summary: 'leaf d',
                taskId: tid,
                implementedFiles: ['crates/engine/src/d.rs'],
                testFiles: ['crates/engine/src/d.rs'],
                dischargedPlaceholders: [],
              };
            }
            const stem = req.prompt.includes('src/a.c')
              ? 'a'
              : req.prompt.includes('src/b.c')
                ? 'b'
                : 'c';
            const rel = `crates/engine/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return {
              status: 'completed',
              summary: stem,
              taskId: tid,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              ...(stem === 'a'
                ? {
                    wiringDelta: {
                      // Step B sanitizer must strip `exports` while preserving `manifestDeps`
                      exports: ['pub use a::fn_a;'],
                      manifestDeps: { memchr: '2.7' },
                    },
                  }
                : {}),
            };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/engine/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c', 'fn_d'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build') && req.cwd.includes('leaf-')) {
            const libRs = await readFile(join(req.cwd, 'crates/engine/src/lib.rs'), 'utf-8').catch(() => '');
            const cargoToml = await readFile(join(req.cwd, 'crates/engine/Cargo.toml'), 'utf-8').catch(() => '');
            if (libRs.includes('pub mod d;')) {
              const hasSiblings = libRs.includes('pub mod a;') && libRs.includes('pub mod b;');
              const hasPriorDep = cargoToml.includes('memchr = "2.7"');
              const strippedExportAbsent = !libRs.includes('pub use a::fn_a;');
              if (leafDAttempts === 1) {
                // Simulate a transient attempt-1 failure to verify attempt-2 restores candidateTreeOid cleanly
                // and still re-wires siblings a & b without needing wiringDelta on leaf d!
                return { exitCode: 1, stdout: '', stderr: 'transient attempt-1 failure', durationMs: 2, timedOut: false };
              }
              leafDSawSiblingModulesInBuild = hasSiblings;
              leafDSawPriorManifestDepInBuild = hasPriorDep;
              leafDSawStrippedExportAbsent = strippedExportAbsent;
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:engine' });
    expect(res.status).toBe('stopped');
    expect(leafDAttempts).toBe(2);
    expect(leafDSawWiringPolicyPrompt).toBe(true);
    expect(leafDSawCleanLibOnRetry).toBe(true);
    expect(leafDSawSiblingModulesInBuild).toBe(true);
    expect(leafDSawPriorManifestDepInBuild).toBe(true);
    expect(leafDSawStrippedExportAbsent).toBe(true);
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const gates = ledger.listGateResults({ scopeKind: 'task' })
        .filter((gate) => gate.gateName.startsWith('task-build:') && gate.evidence?.['verificationTreeOid']);
      expect(gates.length).toBeGreaterThan(0);
      for (const gate of gates) {
        expect(gate.evidence?.['verificationTreeOid']).not.toBe(gate.treeOid);
        const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-sibling-wiring' });
        const pure = await repo.readTreeEntries(gate.treeOid);
        const wired = await repo.readTreeEntries(gate.evidence!['verificationTreeOid'] as string);
        expect(pure.get('crates/engine/src/lib.rs')?.oid).not.toBe(wired.get('crates/engine/src/lib.rs')?.oid);
      }
    } finally {
      ledger.close();
    }
  });

  it.concurrent('matches a baseline failure only by exact structured diagnostic identity', () => {
    const failed = (...findings: GateFinding[]): GateResult => ({ gateName: 'g', tier: 1, passed: false, treeOid: 't', durationMs: 0, findings });
    const diag = (id: string, overrides: Partial<GateFinding> = {}): GateFinding => ({
      id, severity: 'critical', category: 'E0425', message: 'cannot find value `x`', filePath: 'crates/u/src/lib.rs', line: 3, ...overrides,
    });
    const baseline = failed(diag('base:1'), diag('base:2', { filePath: 'crates/u/src/spine.rs' }));

    expect(matchesBaselineFailure(failed(diag('cand:1')), baseline)).toBe(true);
    expect(matchesBaselineFailure(failed(diag('cand:1', { line: 9 })), baseline)).toBe(false);
    expect(matchesBaselineFailure(failed(diag('cand:1', { category: 'E0308' })), baseline)).toBe(false);
    expect(matchesBaselineFailure(failed(diag('cand:1', { message: 'mismatched types' })), baseline)).toBe(false);
    expect(matchesBaselineFailure(failed(diag('cand:1'), diag('cand:2', { line: 9 })), baseline)).toBe(false);
    const opaque = diag('cmd', { filePath: undefined, line: undefined, message: 'build exited 1' });
    expect(matchesBaselineFailure(failed(opaque), failed(opaque))).toBe(false);
    expect(matchesBaselineFailure(failed(diag('cand:1')), { ...baseline, passed: true })).toBe(false);
  });

  it.concurrent('sanitizeStepBLeafWiringDelta strips exports, scopes modules to owned existing files, skips TS/JS modules, and preserves manifestDeps', () => {
    const rustPack = resolveTargetLanguagePack('rust');
    const tsPack = resolveTargetLanguagePack('typescript');
    const pyPack = resolveTargetLanguagePack('python');

    expect(
      sanitizeStepBLeafWiringDelta({
        delta: undefined,
        unitTargetPath: 'crates/u',
        allowedWritePaths: ['crates/u/src/a.rs'],
        existingFiles: new Set(['crates/u/src/a.rs']),
        pack: rustPack,
      }),
    ).toBeUndefined();

    // Rust: strips exports, keeps owned existing `a` and `parse::part_01`, drops sibling `b` & missing `ghost`
    const rustSanitized = sanitizeStepBLeafWiringDelta({
      delta: {
        modules: ['a', 'b', 'ghost', 'parse::part_01'],
        exports: ['a::fn_a'],
        manifestDeps: { serde: '1.0' },
        manifestEntries: { feature: 'std' },
      },
      unitTargetPath: 'crates/u',
      allowedWritePaths: ['crates/u/src/a.rs', 'crates/u/src/parse/part_01.rs', 'crates/u/src/ghost.rs'],
      existingFiles: new Set(['crates/u/src/a.rs', 'crates/u/src/b.rs', 'crates/u/src/parse/part_01.rs']),
      pack: rustPack,
      taskId: 't-a',
    });
    expect(rustSanitized).toEqual({
      modules: ['a', 'parse::part_01'],
      manifestDeps: { serde: '1.0' },
      manifestEntries: { feature: 'std' },
    });

    // TypeScript: skips modules (glob-reexport semantics) and exports -> returns undefined when empty
    expect(
      sanitizeStepBLeafWiringDelta({
        delta: { modules: ['math'], exports: ["export { add } from './math.js';"] },
        unitTargetPath: 'packages/u',
        allowedWritePaths: ['packages/u/src/math.ts'],
        existingFiles: new Set(['packages/u/src/math.ts']),
        pack: tsPack,
      }),
    ).toBeUndefined();

    // Python: keeps owned existing module, drops unowned sibling
    const pySanitized = sanitizeStepBLeafWiringDelta({
      delta: { modules: ['utils', 'other'], exports: ['from .utils import run'] },
      unitTargetPath: 'py_pkg',
      allowedWritePaths: ['py_pkg/utils.py'],
      existingFiles: new Set(['py_pkg/utils.py', 'py_pkg/other.py']),
      pack: pyPack,
    });
    expect(pySanitized).toEqual({ modules: ['utils'] });
  });

  it.concurrent('enforces Step B leaf wiring sanitization, ownership-scoped modules, and manifest policy re-read during Step B', async () => {
    const root = await makeTempDir('wide-unit-stepb-sanitize');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int fn_c(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stepb-sanitize',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test',
          dependencyGraph: replayDependencyGraphCommand,
        },
      },
      policy: {
        allowExternalDependencies: true,
        prohibitedDependencies: ['forbidden-crate'],
        sourcePolicyCommand: replaySourcePolicyCommand,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let leafAAttempts = 0;
    let leafASawProhibitedDiag = false;
    let stepCLibRs = '';
    let resolvedGraphs = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-stepb-sanitize',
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
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
            patterns: '# Patterns',
            charter: '# Charter',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const tid = req.taskId ?? 'unknown';
          if (tid === 'spine:core') {
            await writeTargetFile(req.cwd, 'crates/core/src/spine.rs', 'pub struct Spine;\n');
            return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/core/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
          }
          if (tid === 'integrate:core') {
            stepCLibRs = await readFile(join(req.cwd, 'crates/core/src/lib.rs'), 'utf-8');
            return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
          }
          const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
          const rel = `crates/core/src/${stem}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          if (stem === 'a') {
            leafAAttempts += 1;
            if (leafAAttempts === 1) {
              return {
                status: 'completed',
                summary: 'a bad dep',
                taskId: tid,
                implementedFiles: [rel],
                testFiles: [rel],
                dischargedPlaceholders: [],
                wiringDelta: {
                  modules: ['a', 'b', 'ghost'],
                  exports: ['pub use a::fn_a;'],
                  manifestDeps: { 'forbidden-crate': '1.0' },
                },
              };
            }
            if (req.prompt.includes('forbidden-crate')) leafASawProhibitedDiag = true;
            return {
              status: 'completed',
              summary: 'a fixed',
              taskId: tid,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              wiringDelta: {
                modules: ['a', 'b', 'ghost'],
                exports: ['pub use a::fn_a;'],
              },
            };
          }
          return { status: 'completed', summary: stem, taskId: tid, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }, async req => {
        const source = replaySourcePolicy(req);
        if (source) return source;
        const report = await replayWorkspaceDependencyGraph(req, ['crates/core']);
        if (report) resolvedGraphs++;
        return report;
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(resolvedGraphs).toBe(1);
    // Manifest re-read caught `forbidden-crate` on attempt 1!
    expect(leafAAttempts).toBe(2);
    expect(leafASawProhibitedDiag).toBe(true);
    // Step B leaf `exports` and hallucinated `ghost` module were stripped before Step C
    expect(stepCLibRs).not.toContain('pub use a::fn_a;');
    expect(stepCLibRs).not.toContain('pub mod ghost;');
    expect(stepCLibRs).toContain('pub mod a;');
    expect(stepCLibRs).toContain('pub mod b;');
    expect(stepCLibRs).toContain('pub mod c;');
  });

  it.concurrent('resumes legacy #396 WIP checkpoints with overlapping fts5 varint exports cleanly via deduplicated barrel merge', async () => {
    const root = await makeTempDir('wide-unit-legacy-fts5-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/varint.c'), 'int fts5_get_varint_len(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/expr.c'), 'int fts5_expr(int x) { return fts5_get_varint_len(x); }\n');
    await writeFile(join(sourceDir, 'src/index.c'), 'int fts5_index(int x) { return fts5_get_varint_len(x); }\n');
    await writeFile(join(sourceDir, 'src/vocab.c'), 'int fts5_vocab(int x) { return fts5_get_varint_len(x); }\n');
    await writeFile(join(sourceDir, 'src/driver.c'), 'int fts5_driver(int x) { return fts5_expr(x) + fts5_index(x) + fts5_vocab(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'legacy-fts5-resume',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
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
      { path: 'src/varint.c', symbol: 'fts5_get_varint_len', lines: 400 },
      { path: 'src/expr.c', symbol: 'fts5_expr', lines: 400, calls: ['fts5_get_varint_len'] },
      { path: 'src/index.c', symbol: 'fts5_index', lines: 400, calls: ['fts5_get_varint_len'] },
      { path: 'src/vocab.c', symbol: 'fts5_vocab', lines: 400, calls: ['fts5_get_varint_len'] },
      { path: 'src/driver.c', symbol: 'fts5_driver', lines: 400, calls: ['fts5_expr', 'fts5_index', 'fts5_vocab'] },
    ]);

    let crashOnDriver = true;
    let leafDriverLibRs = '';
    let stepCLibRs = '';

    const makeSandbox = () =>
      createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'fts5 wide unit',
              outputFiles: [],
              units: [
                {
                  id: 'fts5',
                  name: 'FTS5',
                  targetPath: 'crates/fts5',
                  sourceFiles: ['src/varint.c', 'src/expr.c', 'src/index.c', 'src/vocab.c', 'src/driver.c'],
                  dependsOn: [],
                },
              ],
              patterns: '# Patterns',
              charter: '# Charter',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const tid = req.taskId ?? 'unknown';
            if (tid === 'spine:fts5') {
              await writeTargetFile(req.cwd, 'crates/fts5/src/spine.rs', 'pub struct Fts5Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/fts5/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (tid === 'integrate:fts5') {
              stepCLibRs = await readFile(join(req.cwd, 'crates/fts5/src/lib.rs'), 'utf-8');
              return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/driver.c')) {
              if (crashOnDriver) {
                throw new Error('simulated crash before driver leaf');
              }
              await writeTargetFile(
                req.cwd,
                'crates/fts5/src/driver.rs',
                'pub fn fts5_driver(x: i32) -> i32 { crate::fts5_get_varint_len(x) }\n#[test] fn t() {}\n',
              );
              return { status: 'completed', summary: 'driver', taskId: tid, implementedFiles: ['crates/fts5/src/driver.rs'], testFiles: ['crates/fts5/src/driver.rs'], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/varint.c')
              ? 'varint'
              : req.prompt.includes('src/expr.c')
                ? 'expr'
                : req.prompt.includes('src/index.c')
                  ? 'index'
                  : 'vocab';
            const rel = `crates/fts5/src/${stem}.rs`;
            const body =
              stem === 'varint'
                ? 'pub fn fts5_get_varint_len(x: i32) -> i32 { x }\npub fn fts5_put_varint(x: i32) -> i32 { x }\npub fn fts5_get_varint(x: i32) -> i32 { x }\n#[test] fn t() {}\n'
                : `pub fn fts5_${stem}(x: i32) -> i32 { crate::fts5_get_varint_len(x) }\n#[test] fn t() {}\n`;
            await writeTargetFile(req.cwd, rel, body);
            return { status: 'completed', summary: stem, taskId: tid, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/fts5/src/lib.rs'], checkedSymbols: ['fts5_get_varint_len', 'fts5_driver'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build') && !crashOnDriver && req.cwd.includes('leaf-')) {
            const lib = await readFile(join(req.cwd, 'crates/fts5/src/lib.rs'), 'utf-8').catch(() => '');
            if (lib.includes('pub mod driver;')) {
              leafDriverLibRs = lib;
              // Simulate rustc E0252 failure if any varint symbol was exported twice!
              const lenMatches = lib.match(/fts5_get_varint_len/g)?.length ?? 0;
              if (lenMatches !== 1) {
                return { exitCode: 1, stdout: '', stderr: `error[E0252]: duplicate fts5_get_varint_len (${lenMatches}x)`, durationMs: 2, timedOut: false };
              }
            }
          }
          return undefined;
        },
      );

    // Run 1: crashes right before `driver` leaf; varint, expr, index, vocab are persisted in WIP
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-legacy-fts5',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: makeSandbox(),
    });
    await expect(rt1.run({ until: 'unit:fts5' })).rejects.toThrow(/simulated crash/);

    // Inject legacy #396 overlapping `wiringDeltas` into the persisted WIP checkpoint
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-legacy-fts5' });
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'));
    const planHash = ledgerCheck.getRunMeta()!.planHash;
    ledgerCheck.startSession({ sessionId: 'inject-wiring-wip', generation: 0, pid: process.pid, hostname: 'fixture', command: 'retry' });
    const existingWip = await gitRepo.loadUnitWip('fts5', { generation: 0, planHash }, ledgerCheck);
    expect(existingWip).toBeDefined();
    expect(existingWip!.state.mode).toBe('wide-unit');
    await gitRepo.saveUnitWip({
      ledger: ledgerCheck,
      state: {
        ...existingWip!.state,
        wiringDeltas: [
          { taskId: 'legacy-t1', delta: { exports: ['pub use varint::{fts5_get_varint_len, fts5_put_varint};'] } },
          { taskId: 'legacy-t2', delta: { exports: ['varint::fts5_get_varint_len'] } },
          { taskId: 'legacy-t3', delta: { exports: ['pub use varint::{fts5_get_varint, fts5_get_varint_len};'] } },
        ],
      },
      treeOid: existingWip!.treeOid,
      expectedOldCommit: existingWip!.commitOid,
      subject: 'inject legacy #396 overlapping fts5 wiringDeltas',
    });
    ledgerCheck.close();

    // Run 2: resume cleanly replays legacy exports through mergeRustBarrelWiring without duplicates!
    crashOnDriver = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-legacy-fts5',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: makeSandbox(),
    });
    const resumed = await rt2.resume({ until: 'unit:fts5' });
    expect(resumed.status).toBe('stopped');
    expect(leafDriverLibRs.match(/fts5_get_varint_len/g)?.length).toBe(1);
    expect(leafDriverLibRs.match(/fts5_put_varint/g)?.length).toBe(1);
    expect(leafDriverLibRs.match(/fts5_get_varint(?!_len)/g)?.length).toBe(1);
    expect(stepCLibRs.match(/fts5_get_varint_len/g)?.length).toBe(1);
    expect(stepCLibRs.match(/fts5_put_varint/g)?.length).toBe(1);
    expect(stepCLibRs.match(/fts5_get_varint(?!_len)/g)?.length).toBe(1);
  });

  it.concurrent('lazy base-tree build probe fails fast in 1 attempt on poisoned prior wiring and does not false-positive on leaf-authored errors', async () => {
    // Sub-case A: Poisoned prior wiring -> fails fast in 1 attempt (not 1 + maxTaskRetries)
    const rootA = await makeTempDir('wide-unit-probe-poisoned');
    const sourceDirA = join(rootA, 'source');
    const targetDirA = join(rootA, 'target');
    const stateDirA = join(rootA, 'state');
    await mkdir(join(sourceDirA, 'src'), { recursive: true });
    await writeFile(join(sourceDirA, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDirA, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDirA, 'src/c.c'), 'int fn_c(int x) { return x; }\n');
    await writeFile(join(sourceDirA, 'src/d.c'), 'int fn_d(int x) { return fn_a(x); }\n');

    const specA = parseMigrationSpec({
      projectName: 'probe-poisoned',
      source: { path: sourceDirA, language: 'c' },
      target: {
        outputPath: targetDirA,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      policy: {
        allowExternalDependencies: true,
        allowedDependencies: ['poisoned-dep'],
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir: stateDirA,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    let poisonedLeafDAttempts = 0;
    let poisonArmed = false;

    const rtA = new AamfRuntime(specA, {
      ...fakeWs.runtimeOptions,
      runId: 'run-probe-poisoned',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDirA, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
        { path: 'src/d.c', symbol: 'fn_d', lines: 400, calls: ['fn_a'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide unit',
              outputFiles: [],
              units: [{ id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c'], dependsOn: [] }],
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
            if (req.prompt.includes('src/d.c')) {
              poisonedLeafDAttempts += 1;
              poisonArmed = true;
              await writeTargetFile(req.cwd, 'crates/engine/src/d.rs', 'pub fn fn_d(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'd', taskId: tid, implementedFiles: ['crates/engine/src/d.rs'], testFiles: ['crates/engine/src/d.rs'], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
            const rel = `crates/engine/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return {
              status: 'completed',
              summary: stem,
              taskId: tid,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              ...(stem === 'a' ? { wiringDelta: { manifestDeps: { 'poisoned-dep': '0.1' } } } : {}),
            };
          }
          if (req.role === 'auditor' && req.taskId) return passingTaskAudit;
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (poisonArmed && req.command.includes('mock-unit-build') && req.cwd.includes('leaf-')) {
            const cargo = await readFile(join(req.cwd, 'crates/engine/Cargo.toml'), 'utf-8').catch(() => '');
            if (cargo.includes('poisoned-dep')) {
              return structuredGateFailure({ id: 'E0252', category: 'E0252', filePath: 'crates/engine/Cargo.toml', message: 'pre-existing host wiring failure' });
            }
          }
          return undefined;
        },
      ),
    });

    await expect(rtA.run({ until: 'unit:engine' })).rejects.toThrow(
      /Pre-existing host\/prior-leaf wiring failure/,
    );
    // Must fail fast on attempt 1 instead of wasting maxTaskRetries=3!
    expect(poisonedLeafDAttempts).toBe(1);

    // Sub-case B: Baseline builds clean, leaf d fails attempt 1 with E0603, retries & succeeds on attempt 2
    const rootB = await makeTempDir('wide-unit-probe-leaf-error');
    const sourceDirB = join(rootB, 'source');
    const targetDirB = join(rootB, 'target');
    const stateDirB = join(rootB, 'state');
    await mkdir(join(sourceDirB, 'src'), { recursive: true });
    await writeFile(join(sourceDirB, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDirB, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDirB, 'src/c.c'), 'int fn_c(int x) { return x; }\n');
    await writeFile(join(sourceDirB, 'src/d.c'), 'int fn_d(int x) { return fn_a(x); }\n');

    const specB = parseMigrationSpec({
      projectName: 'probe-leaf-error',
      source: { path: sourceDirB, language: 'c' },
      target: {
        outputPath: targetDirB,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      policy: {
        allowExternalDependencies: true,
        allowedDependencies: ['memchr'],
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir: stateDirB,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let cleanProbeLeafDAttempts = 0;
    let baselineProbeSawNoLeafD = false;

    const rtB = new AamfRuntime(specB, {
      ...fakeWs.runtimeOptions,
      runId: 'run-probe-leaf-error',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDirB, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
        { path: 'src/d.c', symbol: 'fn_d', lines: 400, calls: ['fn_a'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide unit',
              outputFiles: [],
              units: [{ id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c'], dependsOn: [] }],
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
              return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/d.c')) {
              cleanProbeLeafDAttempts += 1;
              const code =
                cleanProbeLeafDAttempts === 1
                  ? 'pub fn fn_d(x: i32) -> i32 { crate::fn_a(x) }\n#[test] fn t() {}\n'
                  : 'pub fn fn_d(x: i32) -> i32 { crate::a::fn_a(x) }\n#[test] fn t() {}\n';
              await writeTargetFile(req.cwd, 'crates/engine/src/d.rs', code);
              return { status: 'completed', summary: 'd', taskId: tid, implementedFiles: ['crates/engine/src/d.rs'], testFiles: ['crates/engine/src/d.rs'], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
            const rel = `crates/engine/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return {
              status: 'completed',
              summary: stem,
              taskId: tid,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              ...(stem === 'a' ? { wiringDelta: { manifestDeps: { memchr: '2.7' } } } : {}),
            };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/engine/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c', 'fn_d'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build') && req.cwd.includes('leaf-') && cleanProbeLeafDAttempts > 0) {
            const dRs = await readFile(join(req.cwd, 'crates/engine/src/d.rs'), 'utf-8').catch(() => undefined);
            if (dRs === undefined) {
              // Baseline probe materialized checkpointTreeOid without d.rs -> builds clean!
              baselineProbeSawNoLeafD = true;
              return { exitCode: 0, stdout: 'baseline ok', stderr: '', durationMs: 2, timedOut: false };
            }
            if (dRs.includes('crate::fn_a(')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0603]: function `fn_a` is private', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const resB = await rtB.run({ until: 'unit:engine' });
    expect(resB.status).toBe('stopped');
    expect(baselineProbeSawNoLeafD).toBe(true);
    expect(cleanProbeLeafDAttempts).toBe(2);
  });
});
