import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { projectRunState } from '../../../src/observability/index.js';
import { AamfRuntime, areDeterministicGatesPassing, evaluateFailureSignatureProgress, partitionStage4FailureClusters } from '../../../src/pipeline/index.js';
import { extractStage4FailureItems } from '../../../src/verification/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { parseMigrationSpec, type CompilationUnitSpec, type GateResult, type SandboxExecutor } from '../../../src/spec/index.js';
import { MockBackendAdapter, createFakeSourceIndexService, createMockSandbox, createStage4WavesHarness, makeStandardAgentHandler, writeTargetFile } from '../../helpers/stage4-waves-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage4WavesHarness('stage4-audit-convergence');

afterAll(async () => {
  await cleanup();
});

describe('Stage 4/5: Cross-Unit Audit Convergence & Deferred Cold Certification', () => {
  it('derives opaque failure identity from gate exit status, not raw output', () => {
    const opaque = (exitCode: number, output: string): GateResult => ({
      gateName: 'build', tier: 1, passed: false, treeOid: 'a'.repeat(40), durationMs: 1,
      findings: [{ id: 'build:command-failed', severity: 'critical', category: 'build-failure', message: `build exited ${exitCode}: ${output}` }],
      evidence: { gateKind: 'build', exitCode, timedOut: false, opaqueFailure: true, stdout: output, stderr: `error: ${output}` },
    });
    const logger = { info: () => {}, warn: () => {} } as never;
    const evaluate = (results: GateResult[], previous?: ReturnType<typeof evaluateFailureSignatureProgress>) =>
      evaluateFailureSignatureProgress({
        results, previousFailureSig: previous?.currentSig, consecutiveSameFailureWithEdits: previous?.consecutiveSameFailureWithEdits ?? 0,
        maxSameFailureWithEdits: 2, stage: 4, scopeLabel: 'stage4', roundLabel: 'round', stallPrefix: 'stalled', logger,
      });

    const first = evaluate([opaque(1, 'linker failed at 0x1')]);
    const second = evaluate([opaque(1, 'linker failed at 0x2')], first);
    expect(second).toMatchObject({ consecutiveSameFailureWithEdits: 1, progressed: false });
    expect(evaluate([opaque(1, 'linker failed at 0x3')], second).stallError).toMatch(/^stalled after 2/);
    expect(evaluate([opaque(101, 'linker failed at 0x3')], second)).toMatchObject({ consecutiveSameFailureWithEdits: 0, progressed: true });
  });

  it('preserves multiple distinct cross-unit audit findings on the same file and clusters multi-unit audit findings for parallel waves', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'capi', name: 'C API', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];
    const results: GateResult[] = [
      {
        gateName: 'verified-build',
        tier: 3,
        passed: true,
        treeOid: 'a'.repeat(40),
        durationMs: 1,
        findings: [],
        evidence: { gateKind: 'build' },
      },
      {
        gateName: 'verified-cross-unit-audit',
        tier: 3,
        passed: false,
        treeOid: 'a'.repeat(40),
        durationMs: 1,
        findings: [
          {
            id: 'missing-export:crates/capi/src/lib.rs:exports',
            severity: 'critical',
            category: 'missing-export',
            filePath: 'crates/capi/src/lib.rs',
            line: 100,
            message: 'Missing C export foo',
          },
          {
            id: 'abi:crates/capi/src/lib.rs:callbacks',
            severity: 'critical',
            category: 'abi',
            filePath: 'crates/capi/src/lib.rs',
            line: 200,
            message: 'Missing callback table bar',
          },
          {
            id: 'unwired:crates/engine/src/vtab.rs:vocab',
            severity: 'critical',
            category: 'unwired-integration',
            filePath: 'crates/engine/src/vtab.rs',
            line: 45,
            message: 'Virtual table module not registered',
          },
          {
            id: 'parity:crates/engine/src/vtab.rs:destroy',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/vtab.rs',
            line: 90,
            message: 'xDestroy rejected prematurely',
          },
        ],
        evidence: { gateKind: 'semantic-audit' },
      },
    ];

    const items = extractStage4FailureItems(results, units);
    expect(items).toHaveLength(4);
    expect(areDeterministicGatesPassing(results)).toBe(true);

    const partition = partitionStage4FailureClusters({
      results,
      maxClusters: 2,
      units,
    });
    expect(partition.totalItems).toBe(4);
    expect(partition.clusters).toHaveLength(2);
    expect(
      partition.clusters
        .map((c) => c.targetUnits)
        .sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? '')),
    ).toEqual([['capi'], ['engine']]);
  });

  it('converges pre-safe/verified cross-unit audit failures through bounded resolver repair, mandatory cold re-verification, and re-audit', async () => {
    const root = await makeTempDir('stage4-verified-audit-retry');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-verified-audit-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 4, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let stage4AuditCalls = 0;
    let resolverCalls = 0;
    let sawSuggestedFix = false;
    const oracleWarmFlags: boolean[] = [];

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 unit audit passed',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        stage4AuditCalls += 1;
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
          const fixed = content.includes('AUDIT_EXPORT_FIXED');
          return {
            json: {
              status: 'completed',
              summary: fixed ? 'Confirmed export fixed' : 'Export still missing',
              outputFiles: [],
              passed: fixed,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
              verdicts: [
                {
                  findingId: 'missing-export:crates/u1/src/impl_u1.rs:core_fn',
                  status: fixed ? 'confirmed-fixed' : 'incomplete',
                  evidence: fixed ? 'Found AUDIT_EXPORT_FIXED' : 'Missing AUDIT_EXPORT_FIXED',
                },
              ],
            },
          };
        }
        if (!content.includes('AUDIT_EXPORT_FIXED')) {
          return {
            json: {
              status: 'completed',
              summary: 'Cross-unit audit found missing export',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [
                {
                  id: 'missing-export:crates/u1/src/impl_u1.rs:core_fn',
                  severity: 'critical',
                  category: 'missing-export',
                  filePath: 'crates/u1/src/impl_u1.rs',
                  repairPaths: ['crates/u1/src/impl_u1.rs'],
                  line: 1,
                  message: 'core_fn export missing from C surface',
                  suggestedFix: 'Export core_fn with AUDIT_EXPORT_FIXED marker',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Cross-unit audit clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        if (req.prompt.includes('Export core_fn with AUDIT_EXPORT_FIXED marker')) {
          sawSuggestedFix = true;
        }
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// AUDIT_EXPORT_FIXED\npub fn run_u1() -> i32 { 42 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 42); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed cross-unit audit finding',
            resolvedFindingIds: ['missing-export:crates/u1/src/impl_u1.rs:core_fn'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleWarmFlags.push(Boolean(req.env?.['CARGO_TARGET_DIR']));
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-verified-audit-retry',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    // Pass 1 discovery + diff-anchored confirmation + Pass 2 discovery on changed shard
    expect(stage4AuditCalls).toBe(3);
    expect(resolverCalls).toBe(1);
    expect(sawSuggestedFix).toBe(true);
    // Round 1 cold -> audit fail -> resolver edit -> Round 2 warm -> Round 2 mandatory cold -> audit pass
    expect(oracleWarmFlags).toEqual([false, true, false]);
  });

  it('fails fast without invoking resolver when the cross-unit auditor invocation itself errors, and respects maxConvergenceRounds on unresolved audit findings', async () => {
    const root = await makeTempDir('stage4-audit-error-and-budget');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    // Part A: auditor invocation fails (non-zero exit) -> do NOT send auditor crash to resolver
    let resolverCallsPartA = 0;
    const specA = parseMigrationSpec({
      projectName: 'stage4-audit-crash',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 3, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const baseHandlerA = makeStandardAgentHandler(units, {
      resolver: async () => {
        resolverCallsPartA += 1;
        return {
          json: {
            status: 'completed',
            summary: 'should not be called',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });
    const sandboxA: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (
          req.profile === 'online-agent'
          && req.command === 'mock-agent'
          && req.args?.[0] === 'auditor'
          && (req.stdin ?? '').includes('Cross-Unit Final Audit Scope')
        ) {
          return { exitCode: 1, stdout: '', stderr: 'auditor process crashed', durationMs: 1, timedOut: false };
        }
        return createMockSandbox(baseHandlerA).exec(req);
      },
    };

    const runtimeA = new AamfRuntime(specA, {
      ...fakeWs.runtimeOptions,
      runId: 'run-audit-crash',
      sandbox: sandboxA,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    await expect(runtimeA.run({ until: 'verified' })).rejects.toThrow(
      /Stage 5 cross-unit audit failed before safe\/verified/i,
    );
    expect(resolverCallsPartA).toBe(0);

    // Part B: maxConvergenceRounds: 1 with persistent audit finding -> fails cleanly with zero resolver calls
    const rootB = await makeTempDir('stage4-audit-budget-one');
    const stateDirB = join(rootB, 'state');
    const targetDirB = join(rootB, 'target');
    let resolverCallsPartB = 0;
    const specB = parseMigrationSpec({
      projectName: 'stage4-audit-budget-one',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDirB,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 1, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: stateDirB, confinement: { enabled: false } },
    });
    const handlerB = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'unit audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'unresolved cross-unit finding',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
            findings: [
              {
                id: 'parity:u1:missing',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u1/src/impl_u1.rs',
                repairPaths: ['crates/u1/src/impl_u1.rs'],
                message: 'still missing feature',
              },
            ],
          },
        };
      },
      resolver: async () => {
        resolverCallsPartB += 1;
        return {
          json: {
            status: 'completed',
            summary: 'should not run with maxConvergenceRounds=1',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });
    const runtimeB = new AamfRuntime(specB, {
      ...fakeWs.runtimeOptions,
      runId: 'run-audit-budget-one',
      sandbox: createMockSandbox(handlerB),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    await expect(runtimeB.run({ until: 'verified' })).rejects.toThrow(
      /Stage 5 cross-unit audit failed before safe\/verified after 1 attempt\(s\)/i,
    );
    expect(resolverCallsPartB).toBe(0);
  });

  it('recovers post-finalization role regressions and final cross-unit audit failures via bounded convergence before recording safe/final', async () => {
    const root = await makeTempDir('stage4-finalization-and-final-audit-retry');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-finalization-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 3, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let e2eRepairCalls = 0;
    let finalAuditRepairCalls = 0;
    let finalAuditCalls = 0;
    let sawVerifiedAudit = false;

    const handler = makeStandardAgentHandler(units, {
      'e2e-tester': async (req) => {
        // Introduce a failing E2E test that triggers post-e2e-tester resolver recovery
        await writeTargetFile(req.cwd, 'tests/e2e.rs', '// BROKEN_E2E\n#[test] fn e2e_ok() { panic!(); }\n');
        return {
          json: {
            status: 'completed',
            summary: 'Added initial e2e test',
            suites: [{ name: 'e2e', filePath: 'tests/e2e.rs', coveredUnits: ['u1'], scenarios: ['smoke'] }],
          },
        };
      },
      'doc-writer': async (req) => {
        await writeTargetFile(req.cwd, 'MIGRATION.md', '# Draft docs (NEEDS_FINAL_AUDIT_FIX)\n');
        return {
          json: {
            status: 'completed',
            summary: 'Added migration docs',
            documents: [{ path: 'MIGRATION.md', kind: 'migration-notes', title: 'Migration Notes' }],
          },
        };
      },
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        const docs = await readFile(join(req.cwd, 'MIGRATION.md'), 'utf-8').catch(() => '');
        if (!docs) {
          // Pre-safe/verified cross-unit audit passes cleanly
          sawVerifiedAudit = true;
          return {
            json: {
              status: 'completed',
              summary: 'verified audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        // Final cross-unit audit after e2e-tester + doc-writer
        finalAuditCalls += 1;
        if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
          const fixed = !docs.includes('NEEDS_FINAL_AUDIT_FIX');
          return {
            json: {
              status: 'completed',
              summary: fixed ? 'final audit confirmed fixed' : 'draft marker still present',
              outputFiles: [],
              passed: fixed,
              coverage: { checkedFiles: ['MIGRATION.md', 'tests/e2e.rs'], checkedSymbols: [] },
              findings: [],
              verdicts: [
                {
                  findingId: 'docs:MIGRATION.md:stale-note',
                  status: fixed ? 'confirmed-fixed' : 'incomplete',
                  evidence: fixed ? 'Draft marker removed from MIGRATION.md' : 'Draft marker remains',
                },
              ],
            },
          };
        }
        if (docs.includes('NEEDS_FINAL_AUDIT_FIX')) {
          return {
            json: {
              status: 'completed',
              summary: 'final audit found doc mismatch',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['MIGRATION.md'], checkedSymbols: [] },
              findings: [
                {
                  id: 'docs:MIGRATION.md:stale-note',
                  severity: 'major',
                  category: 'documentation',
                  filePath: 'MIGRATION.md',
                  repairPaths: ['MIGRATION.md'],
                  message: 'MIGRATION.md contains unresolved draft marker',
                  suggestedFix: 'Replace draft marker with verified documentation',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'final audit ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['MIGRATION.md', 'tests/e2e.rs'], checkedSymbols: [] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        if (req.prompt.includes('final-e2e-tester')) {
          e2eRepairCalls += 1;
          await writeTargetFile(req.cwd, 'tests/e2e.rs', '// FIXED_E2E\n#[test] fn e2e_ok() { assert!(true); }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Repaired broken E2E test',
              resolvedFindingIds: ['e2e'],
              unresolvedFindingIds: [],
              modifiedFiles: ['tests/e2e.rs'],
            },
          };
        }
        finalAuditRepairCalls += 1;
        await writeTargetFile(req.cwd, 'MIGRATION.md', '# Verified Migration Notes\n');
        return {
          json: {
            status: 'completed',
            summary: 'Fixed final audit doc finding',
            resolvedFindingIds: ['docs:MIGRATION.md:stale-note'],
            unresolvedFindingIds: [],
            modifiedFiles: ['MIGRATION.md'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-test') {
        const e2e = await readFile(join(req.cwd, 'tests/e2e.rs'), 'utf-8').catch(() => '');
        if (e2e.includes('BROKEN_E2E')) {
          return { exitCode: 1, stdout: 'test e2e_ok ... FAILED', stderr: 'e2e panic', durationMs: 1, timedOut: false };
        }
      }
      if (req.command === 'verify-oracle') {
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-finalization-retry',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'final' });
    expect(res.status).toBe('completed');
    expect(res.stage5?.stoppedAtVerified).toBe(false);
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(sawVerifiedAudit).toBe(true);
    expect(e2eRepairCalls).toBe(1);
    expect(finalAuditCalls).toBe(2);
    expect(finalAuditRepairCalls).toBe(1);

    // Final tree must have BOTH passing cold verification AND passing final-cross-unit-audit!
    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const finalSp = ledger.getSafePoint('final');
      expect(finalSp?.treeOid).toBe(res.stage5?.finalTree);
      const finalGates = ledger
        .listGateResults({ generation: res.generation })
        .filter((g) => g.treeOid === res.stage5?.finalTree);
      expect(finalGates.some((g) => g.gateName === 'final-test' && g.passed)).toBe(true);
      expect(finalGates.some((g) => g.gateName === 'oracle-verify' && g.passed)).toBe(true);
      expect(finalGates.some((g) => g.gateName === 'final-cross-unit-audit' && g.passed)).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it('retries auditor schema validation errors and routes status=failed auditor findings into Stage 4 convergence', async () => {
    const root = await makeTempDir('stage4-audit-schema-and-semantic');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-audit-schema-semantic',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 3, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let stage4AuditAttempts = 0;
    let resolverCalls = 0;
    let sawSchemaRetryFeedback = false;

    const baseHandler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 unit audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        stage4AuditAttempts += 1;
        if (req.prompt.includes('failed schema validation')) {
          sawSchemaRetryFeedback = true;
        }
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
          const fixed = content.includes('FIXED_FROM_SEMANTIC_AUDIT');
          return {
            json: {
              status: 'completed',
              summary: fixed ? 'Confirmed semantic fix' : 'Still missing fix',
              outputFiles: [],
              passed: fixed,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
              verdicts: [
                {
                  findingId: 'parity:u1:semantic-status',
                  status: fixed ? 'confirmed-fixed' : 'incomplete',
                  evidence: fixed ? 'Verified FIXED_FROM_SEMANTIC_AUDIT' : 'Missing marker',
                },
              ],
            },
          };
        }
        if (!content.includes('FIXED_FROM_SEMANTIC_AUDIT')) {
          // Attempt 2 (after schema retry on attempt 1): returns status="failed" with concrete findings!
          return {
            json: {
              status: 'failed',
              summary: 'Audit failed with concrete defect',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [
                {
                  id: 'parity:u1:semantic-status',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/u1/src/impl_u1.rs',
                  repairPaths: ['crates/u1/src/impl_u1.rs'],
                  message: 'Missing FIXED_FROM_SEMANTIC_AUDIT behavior',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Cross-unit audit passed',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// FIXED_FROM_SEMANTIC_AUDIT\npub fn run_u1() -> i32 { 7 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 7); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed semantic-status audit finding',
            resolvedFindingIds: ['parity:u1:semantic-status'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const baseSandbox = createMockSandbox(baseHandler);
    let injectedMalformedSchemaOnce = false;
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (
          !injectedMalformedSchemaOnce
          && req.profile === 'online-agent'
          && req.command === 'mock-agent'
          && req.args?.[0] === 'auditor'
          && (req.stdin ?? '').includes('Cross-Unit Final Audit Scope')
        ) {
          injectedMalformedSchemaOnce = true;
          stage4AuditAttempts += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              textContent: 'No fenced json block here!',
              usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5 },
            }),
            stderr: '',
            durationMs: 1,
            timedOut: false,
          };
        }
        return baseSandbox.exec(req);
      },
    };

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-audit-schema-semantic',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(sawSchemaRetryFeedback).toBe(true);
    expect(resolverCalls).toBe(1);
    // Attempt 1 (schema error) -> Attempt 2 (retry returns status=failed + findings) -> resolver fixes -> Attempt 3 (confirm) -> Attempt 4 (Pass 2 discovery)
    expect(stage4AuditAttempts).toBe(4);
  });

  it('defers mandatory cold-cache certification until cross-unit audit also passes, avoiding wasted cold rebuilds on intermediate audit rounds', async () => {
    const root = await makeTempDir('defer-cold-until-audit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-defer-cold',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 5, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const oracleWarmFlags: boolean[] = [];
    let resolverRound = 0;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: { status: 'completed', summary: 'stage3 ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: [] }, findings: [] },
          };
        }
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
          const step1Fixed = content.includes('AUDIT_STEP_1');
          const step2Fixed = content.includes('AUDIT_STEP_2');
          const verdicts = [
            ...(req.prompt.includes('`audit:step1`')
              ? [{ findingId: 'audit:step1', status: step1Fixed ? 'confirmed-fixed' : 'incomplete', evidence: step1Fixed ? 'AUDIT_STEP_1 present' : 'missing' }]
              : []),
            ...(req.prompt.includes('`audit:step2`')
              ? [{ findingId: 'audit:step2', status: step2Fixed ? 'confirmed-fixed' : 'incomplete', evidence: step2Fixed ? 'AUDIT_STEP_2 present' : 'missing' }]
              : []),
          ];
          return {
            json: {
              status: 'completed',
              summary: 'Confirmation result',
              outputFiles: [],
              passed: verdicts.every((v) => v.status === 'confirmed-fixed'),
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
              verdicts,
            },
          };
        }
        const openFindings = [];
        if (!content.includes('AUDIT_STEP_1')) {
          openFindings.push({
            id: 'audit:step1',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/u1/src/impl_u1.rs',
            repairPaths: ['crates/u1/src/impl_u1.rs'],
            message: 'missing step1',
          });
        }
        if (!content.includes('AUDIT_STEP_2')) {
          openFindings.push({
            id: 'audit:step2',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/u1/src/impl_u1.rs',
            repairPaths: ['crates/u1/src/impl_u1.rs'],
            message: 'missing step2',
          });
        }
        if (openFindings.length > 0) {
          return {
            json: {
              status: 'completed',
              summary: `audit missing ${openFindings.map((f) => f.id).join(', ')}`,
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: [] },
              findings: openFindings,
            },
          };
        }
        return {
          json: { status: 'completed', summary: 'audit clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: [] }, findings: [] },
        };
      },
      resolver: async (req) => {
        resolverRound += 1;
        const tag = resolverRound === 1 ? 'AUDIT_STEP_1' : 'AUDIT_STEP_1 AUDIT_STEP_2';
        await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', `// ${tag}\npub fn run_u1() -> i32 { 1 }\n`);
        return {
          json: { status: 'completed', summary: `applied ${tag}`, resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleWarmFlags.push(Boolean(req.env?.['CARGO_TARGET_DIR']));
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-defer-cold',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    // Stage 4: cold (passes -> safe/oracle) -> Stage 5: warm oracle guard x2 during audit rounds -> mandatory cold certification!
    expect(oracleWarmFlags).toEqual([false, true, true, false]);

    const s4View = (await projectRunState(stateDir))?.stage4;
    expect(s4View?.currentRound).toBe(1);

    const s5View = (await projectRunState(stateDir))?.stage5;
    expect(s5View?.currentRound).toBe(3);
  });
});
