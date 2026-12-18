import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { parseMigrationSpec, type CompilationUnitSpec, type GateFinding } from '../../../src/spec/index.js';
import { oracleFailure, oracleFinding } from '../../helpers/oracle-report.js';
import { MockBackendAdapter, waveSourceIndex, createMockSandbox, createStage4WavesHarness, makeStandardAgentHandler, writeTargetFile } from '../../helpers/stage4-waves-harness.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { fixtureSourceIndex } from '../../helpers/fixture-source-index.js';
import { commandResult, createScriptedSandbox, fixedCommand, type ScriptedAgentRequest } from '../../helpers/scripted-sandbox.js';
import { cargoTestReport } from '../../helpers/test-reports.js';
import { createTestResources, writeWorkspaceFile } from '../../helpers/test-resources.js';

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
      sourceIndexService: waveSourceIndex([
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
      sourceIndexService: waveSourceIndex([{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(waveRound).toBe(2); // 2 parallel workers in Round 1
    expect(mergeResolveCalls).toBe(1); // Reconciled via Merge-Resolution agent preserving both!
  });

  it('publishes neither the regressed wave tree nor a repair that loses a sibling edit', async ({ onTestFinished }) => {
    const resources = createTestResources();
    onTestFinished(() => resources.cleanup());
    const root = await resources.directory('memory', 'wave-regression');
    const workspace = createKeyedFakeWorkspace();
    resources.defer(() => workspace.clear());
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const runId = 'run-parallel-regression';
    const siblings = [
      { unit: 'u1', source: 'alpha', initial: 'pub fn alpha() -> i32 { 0 }\n', fixed: 'pub fn alpha() -> i32 { 10 }\n' },
      { unit: 'u2', source: 'beta', initial: 'pub fn beta() -> i32 { 0 }\n', fixed: 'pub fn beta() -> i32 { 20 }\n' },
    ].map(sibling => ({ ...sibling, file: `crates/${sibling.unit}/src/impl_${sibling.unit}.rs` }));
    const alpha = siblings[0]!;
    const beta = siblings[1]!;
    const regressedBeta = '// BREAKS_TESTS\n' + beta.fixed;
    const regression = 'regression when both sibling changes are present';
    const fileIn = (cwd: string, file: string) => readFile(join(cwd, file), 'utf8');
    for (const { source } of siblings) {
      await writeWorkspaceFile(sourceDir, `src/${source}.c`, `int ${source}(void) { return 1; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-regression',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 5, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });
    const script = createScriptedSandbox('clean wave merge with a test regression', {
      agents: [
        {
          label: 'plan independent units',
          when: req => req.role === 'architect' && req.dispatch?.stage === 1,
          respond: () => ({
            status: 'completed', summary: 'independent units', outputFiles: [],
            units: siblings.map(({ unit, source }) => ({
              id: unit, name: source, targetPath: `crates/${unit}`, sourceFiles: [`src/${source}.c`], dependsOn: [],
            })),
            patterns: '# Patterns', boundaryContracts: [],
          }),
        },
        ...siblings.map(sibling => ({
          label: `implement ${sibling.unit}`,
          when: (req: ScriptedAgentRequest) => req.role === 'implementer' && req.unitId === sibling.unit,
          respond: async (req: ScriptedAgentRequest) => {
            await writeWorkspaceFile(req.cwd, sibling.file, sibling.initial);
            return { status: 'completed', summary: `Implemented ${sibling.unit}`, taskId: req.taskId };
          },
        })),
        {
          label: 'Stage 3 audits', repeat: true,
          when: req => req.role === 'auditor' && req.dispatch?.stage === 3,
          respond: req => ({
            status: 'completed', summary: 'Audit ok', outputFiles: [], findings: [],
            coverage: { checkedFiles: siblings.filter(sibling => sibling.unit === req.unitId).map(sibling => sibling.file), checkedSymbols: [] },
          }),
        },
        ...siblings.map((sibling, index) => ({
          label: `wave edit ${sibling.unit}`,
          when: (req: ScriptedAgentRequest) => req.role === 'resolver' && req.dispatch?.stage === 4
            && req.dispatch.scope?.endsWith(`:round-1:cluster-${index + 1}`) === true,
          respond: async (req: ScriptedAgentRequest) => {
            expect(req.prompt.combinedPrompt).toContain(`\`unit:${sibling.unit}\``);
            await writeWorkspaceFile(req.cwd, sibling.file, sibling === beta ? regressedBeta : sibling.fixed);
            return { status: 'completed', summary: 'wave edit', resolvedFindingIds: [], unresolvedFindingIds: [] };
          },
        })),
        {
          label: 'repair clean merge',
          when: req => req.role === 'resolver' && req.dispatch?.stage === 4 && req.prompt.resolverProfile === 'merge',
          respond: async req => {
            expect(req.prompt.combinedPrompt).toContain('post-merge verification failure');
            expect(await fileIn(req.cwd, alpha.file)).toBe(alpha.fixed);
            expect(await fileIn(req.cwd, beta.file)).toBe(regressedBeta);
            await writeWorkspaceFile(req.cwd, beta.file, beta.fixed);
            return { status: 'completed', summary: 'fixed deterministic regression', resolvedFindingIds: [], unresolvedFindingIds: [] };
          },
        },
      ],
      commands: [
        fixedCommand('mock-build'),
        fixedCommand('mock-lint'),
        {
          label: 'test candidate', repeat: true,
          when: req => req.command === 'mock-test',
          respond: async req => {
            if (existsSync(join(req.cwd, alpha.file)) && await fileIn(req.cwd, alpha.file) === alpha.fixed
                && await fileIn(req.cwd, beta.file) === regressedBeta) {
              return commandResult(`AAMF_GATE_FINDINGS_V1 ${JSON.stringify({
                findings: [{ id: 'combined-regression', severity: 'critical', category: 'diagnostic', message: regression, filePath: beta.file }],
              })}\n`, 1, regression);
            }
            return commandResult(cargoTestReport(2));
          },
        },
        {
          label: 'capture oracle',
          when: req => req.command === 'capture-oracle',
          respond: async req => {
            const dir = req.env?.['AAMF_ORACLE_DIR'];
            if (!dir) throw new Error('Expected capture-oracle to specify AAMF_ORACLE_DIR');
            await writeWorkspaceFile(dir, 'golden.json', '{"ok":true}');
            return commandResult('captured');
          },
        },
        {
          label: 'verify oracle', repeat: true,
          when: req => req.command === 'verify-oracle',
          respond: async req => {
            const failures: GateFinding[] = [];
            for (const sibling of siblings) {
              if (await fileIn(req.cwd, sibling.file) === sibling.initial) {
                failures.push(oracleFinding(`${sibling.source}1`, sibling.file, `${sibling.source} wrong value`));
                failures.push(oracleFinding(`${sibling.source}2`, sibling.file, `${sibling.source} missing behavior`));
              }
            }
            return failures.length ? oracleFailure(failures) : commandResult('oracle ok\n');
          },
        },
      ],
    });
    onTestFinished(() => script.assertConsumed());

    const runtime = new AamfRuntime(spec, {
      ...workspace.runtimeOptions, runId,
      sandbox: script.sandbox, backend: script.backend,
      sourceIndexService: fixtureSourceIndex(siblings.map(({ source }) => ({ path: `src/${source}.c`, symbolName: source }))),
    });
    const res = await runtime.run({ until: 'oracle' });
    expect(res.status).toBe('stopped');
    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    resources.defer(() => ledger.close());
    const points = ledger.listSafePoints();
    const promotedTrees = ledger.getCommittedReceipts(res.generation)
      .filter(({ receipt }) => receipt.opId.startsWith('remediation:stage4-'))
      .map(({ receipt }) => receipt.resultTreeOid);
    const gates = ledger.listGateResults({ stage: 4 });
    const failed = gates.find(gate => !gate.passed && gate.findings.some(finding => finding.message.includes(regression)));
    expect(failed?.treeOid, 'regressed merge must have a failed gate bound to its tree').toEqual(expect.any(String));
    expect(promotedTrees, 'regressed merge must not reach the integration head').not.toContain(failed?.treeOid);
    expect(points.map(point => point.treeOid), 'regressed merge must not become a safe point').not.toContain(failed?.treeOid);

    const published = ledger.getSafePoint('oracle');
    expect(published).toBeDefined();
    expect(promotedTrees).toContain(published?.treeOid);
    expect(gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ passed: true, gateName: expect.stringMatching(/test$/), treeOid: published?.treeOid }),
    ]));
    const repo = workspace.createGitRepo({ targetRoot: targetDir, stateDir, runId });
    const entries = await repo.readTreeEntries(published!.treeOid);
    for (const { file, fixed } of siblings) expect(await repo.readBlob(entries.get(file)!.oid)).toBe(fixed);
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
      sourceIndexService: waveSourceIndex([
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
      sourceIndexService: waveSourceIndex([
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
      sourceIndexService: waveSourceIndex([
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
