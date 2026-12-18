import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { parseMigrationSpec, type CompilationUnitSpec, type GateFinding } from '../../../src/spec/index.js';
import { oracleFailure, oracleFinding } from '../../helpers/oracle-report.js';
import { MockBackendAdapter, createFakeSourceIndexService, createMockSandbox, createStage4WavesHarness, makeStandardAgentHandler, writeTargetFile } from '../../helpers/stage4-waves-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage4WavesHarness('stage4-parallel-waves');

afterAll(async () => {
  await cleanup();
});

describe('Stage 4: Parallel Convergence Waves, Conflict Reconciliation & Cancellation', () => {
  it('executes a parallel convergence wave on disjoint subsystems, 3-way merges both cleanly, writes failure manifests, and converges in 1 wave', async () => {
    const root = await makeTempDir('parallel-wave-disjoint');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-disjoint',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 5, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let waveWorkerInvocations = 0;
    let sawFailureSummaryAndManifest = false;
    const workerCacheDirs = new Set<string>();

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        waveWorkerInvocations += 1;
        expect(req.prompt).toContain('Stage 4 Parallel Wave Assignment');
        if (req.env?.['CARGO_TARGET_DIR']) {
          workerCacheDirs.add(req.env['CARGO_TARGET_DIR']);
        }

        const summaryMatch = /`([^`]+failure-summary\.md)`/.exec(req.prompt);
        const manifestMatch = /`([^`]+failure-clusters\.json)`/.exec(req.prompt);
        if (summaryMatch?.[1] && manifestMatch?.[1]) {
          const summaryMd = await readFile(summaryMatch[1], 'utf-8');
          const manifestJson = JSON.parse(await readFile(manifestMatch[1], 'utf-8')) as { totalItems: number; clusters: unknown[] };
          if (summaryMd.includes('Failures by Family') && manifestJson.totalItems === 4 && manifestJson.clusters.length === 2) {
            sawFailureSummaryAndManifest = true;
          }
        }

        // Each worker edits ONLY its assigned subsystem file!
        if (req.prompt.includes('`unit:u1`')) {
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/impl_u1.rs',
            '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed alpha cluster',
              resolvedFindingIds: ['alpha'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }

        await writeTargetFile(
          req.cwd,
          'crates/u2/src/impl_u2.rs',
          '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u2(), 20); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed beta cluster',
            resolvedFindingIds: ['beta'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u2/src/impl_u2.rs'],
          },
        };
      },
    });

    let oracleCalls = 0;
    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleCalls += 1;
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const missing: GateFinding[] = [];
        if (!u1.includes('ALPHA_FIXED')) {
          missing.push(oracleFinding('alpha1', 'crates/u1/src/impl_u1.rs', 'alpha-1.1 wrong value'));
          missing.push(oracleFinding('alpha2', 'crates/u1/src/impl_u1.rs', 'alpha-2.1 wrong value'));
        }
        if (!u2.includes('BETA_FIXED')) {
          missing.push(oracleFinding('beta1', 'crates/u2/src/impl_u2.rs', 'beta-1.1 wrong value'));
          missing.push(oracleFinding('beta2', 'crates/u2/src/impl_u2.rs', 'beta-2.1 wrong value'));
        }
        if (missing.length > 0) {
          return oracleFailure(missing);
        }
        return { exitCode: 0, stdout: 'all 4 tests passed\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-disjoint',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    // Both workers ran in 1 parallel wave with distinct private cache dirs
    expect(waveWorkerInvocations).toBe(2);
    expect(workerCacheDirs.size).toBe(2);
    expect(sawFailureSummaryAndManifest).toBe(true);
    // Oracle ran exactly 3 times: Round 1 cold (fail) -> Round 2 warm (pass) -> Round 2 mandatory cold (pass)!
    expect(oracleCalls).toBe(3);
  });

  it('reconciles a 3-way merge conflict between parallel wave workers via the merge-resolution resolver agent, preserving both workers changes in one wave', async () => {
    const root = await makeTempDir('parallel-wave-conflict');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-conflict',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 5, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let waveRound = 0;
    let mergeResolveCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          waveRound += 1;
          // Both wave workers edit the EXACT same line in crates/u1/src/impl_u1.rs -> guaranteed 3-way merge conflict!
          if (req.prompt.includes('`paths:["verification/alpha.json"]`')) {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
            );
          } else {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// BETA_CONFLICT_LINE\npub fn run_u1() -> i32 { 20 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 20); } }\n',
            );
          }
          return {
            json: {
              status: 'completed',
              summary: 'wave edit',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }

        if (req.prompt.includes('Stage 4 Merge-Resolution Mode')) {
          mergeResolveCalls += 1;
          expect(req.prompt).toContain('preserve ALL already-landed changes');
          expect(req.prompt).toContain('BETA_CONFLICT_LINE');
          const current = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
          // Candidate 1's ALPHA_FIXED MUST be intact with zero conflict markers!
          expect(current).toContain('ALPHA_FIXED');
          expect(current).not.toContain('<<<<<<<');
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/impl_u1.rs',
            '// ALPHA_FIXED BETA_FIXED\npub fn run_u1() -> i32 { 30 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 30); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'reconciled beta onto alpha cleanly',
              resolvedFindingIds: ['beta'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }

        throw new Error('Unexpected serial fallback after merge-resolution');
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const failures: GateFinding[] = [];
        // The findings claim disjoint files; the simulated workers collide on an unclaimed shared edit.
        if (!content.includes('ALPHA_FIXED')) {
          failures.push(oracleFinding('alpha1', 'verification/alpha.json', 'alpha-1.1 failed'));
          failures.push(oracleFinding('alpha2', 'verification/alpha.json', 'alpha-2.1 failed'));
        }
        if (!content.includes('BETA_FIXED')) {
          failures.push(oracleFinding('beta1', 'verification/beta.json', 'beta-1.1 failed'));
          failures.push(oracleFinding('beta2', 'verification/beta.json', 'beta-2.1 failed'));
        }
        if (failures.length > 0) {
          return oracleFailure(failures);
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-conflict',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(waveRound).toBe(2); // 2 parallel workers in Round 1
    expect(mergeResolveCalls).toBe(1); // Reconciled via Merge-Resolution agent preserving both!
  });

  it('reconciles a wave candidate that merges cleanly but regresses deterministic tests via merge-resolution without losing earlier sibling edits', async () => {
    const root = await makeTempDir('parallel-wave-regression');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-regression',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 5, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let waveWorkers = 0;
    let mergeResolveCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          waveWorkers += 1;
          if (req.prompt.includes('`unit:u1`')) {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
            );
          } else {
            // Disjoint file -> merges cleanly in Git, but introduces BREAKS_TESTS regression!
            await writeTargetFile(
              req.cwd,
              'crates/u2/src/impl_u2.rs',
              '// BETA_FIXED BREAKS_TESTS\npub fn run_u2() -> i32 { 20 }\n',
            );
          }
          return {
            json: {
              status: 'completed',
              summary: 'wave edit',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }

        if (req.prompt.includes('Stage 4 Merge-Resolution Mode')) {
          mergeResolveCalls += 1;
          // Worktree has BOTH u1's ALPHA_FIXED and u2's merged candidate so agent repairs u2 while keeping u1!
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8');
          expect(u1).toContain('ALPHA_FIXED');
          expect(u2).toContain('BREAKS_TESTS');
          await writeTargetFile(
            req.cwd,
            'crates/u2/src/impl_u2.rs',
            '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u2(), 20); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'fixed beta post-merge regression cleanly',
              resolvedFindingIds: ['beta'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u2/src/impl_u2.rs'],
            },
          };
        }

        throw new Error('Unexpected serial fallback after merge-resolution');
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-test') {
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        if (u2.includes('BREAKS_TESTS')) {
          return { exitCode: 1, stdout: 'test result: FAILED. 1 passed; 1 failed;\n', stderr: 'regression in u2', durationMs: 1, timedOut: false };
        }
        return undefined;
      }
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const failures: GateFinding[] = [];
        if (!u1.includes('ALPHA_FIXED')) {
          failures.push(oracleFinding('alpha1', 'crates/u1/src/impl_u1.rs', 'alpha-1.1 failed'));
          failures.push(oracleFinding('alpha2', 'crates/u1/src/impl_u1.rs', 'alpha-2.1 failed'));
        }
        if (!u2.includes('BETA_FIXED')) {
          failures.push(oracleFinding('beta1', 'crates/u2/src/impl_u2.rs', 'beta-1.1 failed'));
          failures.push(oracleFinding('beta2', 'crates/u2/src/impl_u2.rs', 'beta-2.1 failed'));
        }
        if (failures.length > 0) {
          return oracleFailure(failures);
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-regression',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(waveWorkers).toBe(2);
    expect(mergeResolveCalls).toBe(1);
  });

  it('restores auto-generated Cargo.lock before snapshotting wave workers so concurrent lockfile dirtiness does not cause 3-way merge conflicts', async () => {
    const root = await makeTempDir('parallel-wave-lockfile');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-lockfile',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let waveWorkers = 0;
    let serialWorkers = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialWorkers += 1;
          return {
            json: {
              status: 'completed',
              summary: 'unexpected serial',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }
        waveWorkers += 1;
        if (req.prompt.includes('`unit:u1`')) {
          await writeTargetFile(req.cwd, 'Cargo.lock', '# dirty from alpha worker\nversion = 3\n');
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/impl_u1.rs',
            '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed alpha',
              resolvedFindingIds: ['alpha'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }

        await writeTargetFile(req.cwd, 'Cargo.lock', '# dirty from beta worker\nversion = 4\n');
        await writeTargetFile(
          req.cwd,
          'crates/u2/src/impl_u2.rs',
          '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u2(), 20); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed beta',
            resolvedFindingIds: ['beta'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u2/src/impl_u2.rs'],
          },
        };
      },
    });

    let oracleCalls = 0;
    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleCalls += 1;
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const missing: GateFinding[] = [];
        if (!u1.includes('ALPHA_FIXED')) {
          missing.push(oracleFinding('alpha1', 'crates/u1/src/impl_u1.rs', 'alpha-1.1 wrong value'));
          missing.push(oracleFinding('alpha2', 'crates/u1/src/impl_u1.rs', 'alpha-2.1 wrong value'));
        }
        if (!u2.includes('BETA_FIXED')) {
          missing.push(oracleFinding('beta1', 'crates/u2/src/impl_u2.rs', 'beta-1.1 wrong value'));
          missing.push(oracleFinding('beta2', 'crates/u2/src/impl_u2.rs', 'beta-2.1 wrong value'));
        }
        if (missing.length > 0) {
          return oracleFailure(missing);
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-lockfile',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(waveWorkers).toBe(2);
    expect(serialWorkers).toBe(0);
    expect(oracleCalls).toBe(3);
  });

  it('aborts cleanly when cancelled during wave merge verification instead of treating cancellation as a gate regression', async () => {
    const root = await makeTempDir('parallel-wave-cancel');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-cancel',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    const ac = new AbortController();
    let waveCheckBuilds = 0;
    let serialWorkers = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialWorkers += 1;
        }
        if (req.prompt.includes('`unit:u1`')) {
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/impl_u1.rs',
            '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n',
          );
        } else {
          await writeTargetFile(
            req.cwd,
            'crates/u2/src/impl_u2.rs',
            '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n',
          );
        }
        return {
          json: {
            status: 'completed',
            summary: 'wave edit',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-build' && req.cwd.includes('stage4-wave-check-')) {
        waveCheckBuilds += 1;
        ac.abort();
        return {
          exitCode: 130,
          stdout: '',
          stderr: 'cancelled',
          durationMs: 1,
          timedOut: false,
          cancelled: true,
        };
      }
      if (req.command === 'verify-oracle') {
        return oracleFailure([
          oracleFinding('alpha1', 'crates/u1/src/impl_u1.rs', 'alpha-1.1 wrong value'),
          oracleFinding('alpha2', 'crates/u1/src/impl_u1.rs', 'alpha-2.1 wrong value'),
          oracleFinding('beta1', 'crates/u2/src/impl_u2.rs', 'beta-1.1 wrong value'),
          oracleFinding('beta2', 'crates/u2/src/impl_u2.rs', 'beta-2.1 wrong value'),
        ]);
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-cancel',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    await expect(runtime.run({ until: 'verified', signal: ac.signal })).rejects.toThrow(
      /Stage 4 parallel wave cancelled/i,
    );
    expect(waveCheckBuilds).toBe(1);
    expect(serialWorkers).toBe(0);
  });

  it('rescues a lint-only wave merge regression via bounded lint-fix instead of discarding the candidate', async () => {
    const root = await makeTempDir('wave-lint-rescue');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-lint-rescue',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let lintRescueCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Merge-Resolution Mode')) {
          lintRescueCalls += 1;
          expect(req.prompt).toContain('clippy::unused_mut');
          await writeTargetFile(
            req.cwd,
            'crates/u2/src/impl_u2.rs',
            '// BETA_FIXED LINT_CLEAN\npub fn run_u2() -> i32 { 20 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed clippy unused_mut warning',
              resolvedFindingIds: ['lint'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u2/src/impl_u2.rs'],
            },
          };
        }
        if (req.prompt.includes('`unit:u1`')) {
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n');
        } else {
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// BETA_FIXED HAS_LINT_WARNING\npub fn run_u2() -> i32 { 20 }\n');
        }
        return {
          json: {
            status: 'completed',
            summary: 'wave fix',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-lint') {
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        if (u2.includes('HAS_LINT_WARNING')) {
          return { exitCode: 1, stdout: '', stderr: 'error: clippy::unused_mut in crates/u2/src/impl_u2.rs', durationMs: 1, timedOut: false };
        }
      }
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const missing: GateFinding[] = [];
        if (!u1.includes('ALPHA_FIXED')) {
          missing.push(
            oracleFinding('alpha1', 'crates/u1/src/impl_u1.rs', 'alpha mismatch 1'),
            oracleFinding('alpha2', 'crates/u1/src/impl_u1.rs', 'alpha mismatch 2'),
          );
        }
        if (!u2.includes('BETA_FIXED')) {
          missing.push(
            oracleFinding('beta1', 'crates/u2/src/impl_u2.rs', 'beta mismatch 1'),
            oracleFinding('beta2', 'crates/u2/src/impl_u2.rs', 'beta mismatch 2'),
          );
        }
        if (missing.length > 0) {
          return oracleFailure(missing);
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wave-lint-rescue',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(lintRescueCalls).toBe(1);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const mergeSpan = ledger.listSpans({ stage: 4 }).find((s) => s.kind === 'stage4-wave-merge');
      expect(mergeSpan?.meta?.['promotedCount']).toBe(2);
      const outcomes = mergeSpan!.meta?.['outcomes'] as Array<{ label: string; status: string; lintRescued?: boolean }>;
      const betaOutcome = outcomes.find((o) => o.label === 'u2');
      expect(betaOutcome?.status).toBe('merged');
      expect(betaOutcome?.lintRescued).toBe(true);
    } finally {
      ledger.close();
    }
  });
});
