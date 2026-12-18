import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { parseMigrationSpec, type CompilationUnitSpec, type GateFinding } from '../../../src/spec/index.js';
import { oracleFailure, oracleFinding } from '../../helpers/oracle-report.js';
import { MockBackendAdapter, createFakeSourceIndexService, createMockSandbox, createStage4WavesHarness, makeStandardAgentHandler, writeTargetFile } from '../../helpers/stage4-waves-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage4WavesHarness('stage4-ownership-handoff-resume');
const compilerImpl = 'crates/compiler/src/impl_compiler.rs';
const engineImpl = 'crates/engine/src/impl_engine.rs';

afterAll(async () => {
  await cleanup();
});

describe('Stage 4: Ownership-Blocked Serial Follow-Up & Resume Handoff Persistence', () => {
  it('schedules a guaranteed serial follow-up on the merged tree when one wave worker succeeds and another reports ownership-blocked findings (including partial edits)', async () => {
    const root = await makeTempDir('wave-ownership-handoff');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/compiler.c'), 'int compile_pragma(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_host(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-ownership-handoff',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 6, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/compiler.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];

    let serialCalls = 0;
    let serialSawEngineSiblingEdit = false;
    let serialSawCompilerPartialEdit = false;
    let serialPromptHadHandoffSection = false;
    let waveCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          waveCalls += 1;
          if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/compiler`')) {
            // Compiler worker applies its local partial edit AND reports the cross-crate PRAGMA finding as ownership-blocked
            await writeTargetFile(
              req.cwd,
              'crates/compiler/src/impl_compiler.rs',
              '// COMPILER_LOCAL_FIXED\npub fn run_compiler() -> i32 { 1 }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Fixed local compiler bug; PRAGMA hook requires sibling-owned crates/engine/src/impl_engine.rs',
                resolvedFindingIds: ['crates/compiler/src/impl_compiler.rs:1'],
                unresolvedFindingIds: ['crates/compiler/src/impl_compiler.rs:2'],
                blockedFindings: [
                  {
                    findingId: 'crates/compiler/src/impl_compiler.rs:2',
                    reason: 'ownership',
                    requiredPaths: ['crates/engine/src/impl_engine.rs'],
                    note: 'Live CompileHost implementation lives in sibling-owned engine crate',
                  },
                ],
                modifiedFiles: ['crates/compiler/src/impl_compiler.rs'],
              },
            };
          }
          // Engine worker fixes its own sibling findings cleanly
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            '// ENGINE_SIBLING_FIXED\npub fn run_engine() -> i32 { 2 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed engine sibling bugs',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/engine/src/impl_engine.rs'],
            },
          };
        }

        // Serial full-workspace follow-up on the merged tree!
        serialCalls += 1;
        const comp = await readFile(join(req.cwd, 'crates/compiler/src/impl_compiler.rs'), 'utf-8').catch(() => '');
        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        serialSawCompilerPartialEdit = comp.includes('COMPILER_LOCAL_FIXED');
        serialSawEngineSiblingEdit = eng.includes('ENGINE_SIBLING_FIXED');
        serialPromptHadHandoffSection =
          req.prompt.includes('Ownership-Blocked Findings From Prior Parallel Wave')
          && req.prompt.includes('crates/engine/src/impl_engine.rs');

        if (serialCalls === 1) {
          // First serial attempt claims resolved without actually fixing the engine hook -> verification must KEEP handoff!
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            '// ENGINE_SIBLING_FIXED INCOMPLETE_ATTEMPT\npub fn run_engine() -> i32 { 2 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Claimed resolved prematurely',
              resolvedFindingIds: ['crates/compiler/src/impl_compiler.rs:2'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/engine/src/impl_engine.rs'],
            },
          };
        }

        await writeTargetFile(
          req.cwd,
          'crates/engine/src/impl_engine.rs',
          '// ENGINE_SIBLING_FIXED ENGINE_PRAGMA_HOST_FIXED\npub fn run_engine() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Implemented live CompileHost PRAGMA hook in engine',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/engine/src/impl_engine.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const comp = await readFile(join(req.cwd, 'crates/compiler/src/impl_compiler.rs'), 'utf-8').catch(() => '');
        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        const findings: GateFinding[] = [];
        if (!comp.includes('COMPILER_LOCAL_FIXED')) {
          findings.push({
            ...oracleFinding('compiler-local', compilerImpl, 'compiler local bug'), filePath: compilerImpl, line: 1,
          });
        }
        if (!eng.includes('ENGINE_PRAGMA_HOST_FIXED')) {
          findings.push({
            ...oracleFinding('compiler-pragma', compilerImpl, 'PRAGMA hook falls through to default in engine live host'),
            filePath: compilerImpl, line: 2,
          });
        }
        if (!eng.includes('ENGINE_SIBLING_FIXED')) {
          findings.push(
            oracleFinding('engine-1', engineImpl, 'engine sibling bug 1'),
            oracleFinding('engine-2', engineImpl, 'engine sibling bug 2'),
          );
        }
        if (findings.length > 0) {
          return oracleFailure(findings);
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-ownership-handoff',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_pragma' },
        { path: 'src/engine.c', symbolName: 'engine_host' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(waveCalls).toBe(2); // Round 1 ran 2 parallel wave workers
    expect(serialCalls).toBe(2); // Round 2 + Round 3 ran serially until verification cleared the finding
    expect(serialSawCompilerPartialEdit).toBe(true);
    expect(serialSawEngineSiblingEdit).toBe(true);
    expect(serialPromptHadHandoffSection).toBe(true);

    // Handoff must be cleared from run.db once verification passes
    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledger.loadStage4PendingHandoff(0, 'verified')).toBeUndefined();
      const waveMerge = ledger.listSpans({ stage: 4 }).find((s) => s.kind === 'stage4-wave-merge');
      expect(waveMerge?.meta?.['promotedCount']).toBe(2);
      expect(waveMerge?.meta?.['ownershipBlockedCount']).toBe(1);
    } finally {
      ledger.close();
    }
  });

  it.each(['round budget', 'handoff commit'] as const)('resumes Stage 4 ownership handoff after interruption at %s', async boundary => {
    const root = await makeTempDir('wave-handoff-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/compiler.c'), 'int compile_pragma(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_host(int x) { return x; }\n');

    const makeSpec = (maxConvergenceRounds: number) =>
      parseMigrationSpec({
        projectName: 'stage4-handoff-resume',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds, stage4ParallelWidth: 2 },
        agents: { runtime: 'replay', concurrency: 2 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/compiler.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];

    const oracleExec = async (req: { command: string; cwd: string }) => {
      if (req.command !== 'verify-oracle') return undefined;
      const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
      const findings: GateFinding[] = [];
      if (!eng.includes('ENGINE_PRAGMA_HOST_FIXED')) {
        findings.push(
          { ...oracleFinding('compiler-pragma-1', compilerImpl, 'PRAGMA 1 missing on engine live host'), filePath: compilerImpl, line: 10 },
          { ...oracleFinding('compiler-pragma-2', compilerImpl, 'PRAGMA 2 missing on engine live host'), filePath: compilerImpl, line: 20 },
        );
      }
      if (!eng.includes('ENGINE_SIBLING_FIXED')) {
        findings.push(
          oracleFinding('engine-1', engineImpl, 'engine bug 1'),
          oracleFinding('engine-2', engineImpl, 'engine bug 2'),
        );
      }
      if (!eng.includes('ENGINE_FOLLOWUP_2')) {
        findings.push(
          oracleFinding('engine-3', engineImpl, 'engine remaining bug 3'),
          oracleFinding('engine-4', engineImpl, 'engine remaining bug 4'),
        );
      }
      if (findings.length > 0) {
        return oracleFailure(findings);
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
    };

    // Session 1: maxConvergenceRounds = 2 => Round 1 runs parallel wave (engine merges, compiler reports ownership-blocked),
    // Round 2 re-verifies and stops at attempt budget BEFORE invoking serial resolver — handoff must remain in run.db!
    const session1Handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/compiler`')) {
          const ids = [
            'crates/compiler/src/impl_compiler.rs:10',
            'crates/compiler/src/impl_compiler.rs:20',
          ];
          return {
            json: {
              status: 'failed',
              summary: 'Requires changes to sibling-owned crates/engine/src/impl_engine.rs',
              resolvedFindingIds: [],
              unresolvedFindingIds: ids,
              blockedFindings: ids.map((id) => ({
                findingId: id,
                reason: 'ownership',
                requiredPaths: ['crates/engine/src/impl_engine.rs'],
              })),
              modifiedFiles: [],
            },
          };
        }
        await writeTargetFile(
          req.cwd,
          'crates/engine/src/impl_engine.rs',
          '// ENGINE_SIBLING_FIXED\npub fn run_engine() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed first two engine bugs',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/engine/src/impl_engine.rs'],
          },
        };
      },
    });

    const runtime1 = new AamfRuntime(makeSpec(2), {
      ...fakeWs.runtimeOptions,
      runId: 'run-handoff-resume',
      sandbox: createMockSandbox(session1Handler, oracleExec),
      backend: new MockBackendAdapter(),
      ledger: { onWrite: ({ phase, target }) => {
        if (boundary === 'handoff commit' && phase === 'afterCommit' && target?.kind === 'stage4-handoff') {
          expect(target.scope).toBe('oracle');
          throw new Error('injected stop after durable oracle handoff');
        }
      } },
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_pragma' },
        { path: 'src/engine.c', symbolName: 'engine_host' },
      ]),
    });

    await expect(runtime1.run({ until: 'verified' })).rejects.toThrow(
      boundary === 'handoff commit' ? 'injected stop after durable oracle handoff' : /Stage 4 functional\/oracle verification failed/,
    );

    // Confirm pending handoff survived Session 1 durably in run.db
    const ledgerMid = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const saved = ledgerMid.loadStage4PendingHandoff(0, 'oracle');
      expect(saved).toBeDefined();
      expect(saved!.blockedFindings).toHaveLength(2);
      expect(saved!.blockedFindings.map((finding) => finding.subject)).toEqual(expect.arrayContaining([
        'crates/compiler/src/impl_compiler.rs:10', 'crates/compiler/src/impl_compiler.rs:20',
      ]));
      expect(saved!.blockedFindings[0]?.requiredPaths).toEqual(['crates/engine/src/impl_engine.rs']);
    } finally {
      ledgerMid.close();
    }

    // Session 2: resume() must restore pending handoff and run full-workspace serial resolver on the merged tree
    // (NOT another parallel wave, even though 2 families / 4 items are still failing!)
    let session2WaveCalls = 0;
    let session2SerialCalls = 0;
    let session2SerialSawMergedEdit = false;

    const session2Handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          session2WaveCalls += 1;
          return { json: { status: 'failed', summary: 'unexpected wave', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        }
        session2SerialCalls += 1;
        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        session2SerialSawMergedEdit = eng.includes('ENGINE_SIBLING_FIXED');
        expect(req.prompt).toContain('Ownership-Blocked Findings From Prior Parallel Wave');
        expect(req.prompt).toContain('crates/compiler/src/impl_compiler.rs:10');
        expect(req.prompt).toContain('crates/compiler/src/impl_compiler.rs:20');
        await writeTargetFile(
          req.cwd,
          'crates/engine/src/impl_engine.rs',
          '// ENGINE_SIBLING_FIXED ENGINE_PRAGMA_HOST_FIXED ENGINE_FOLLOWUP_2\npub fn run_engine() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Resolved cross-boundary PRAGMA hooks and remaining engine findings serially',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/engine/src/impl_engine.rs'],
          },
        };
      },
    });

    const runtime2 = new AamfRuntime(makeSpec(4), {
      ...fakeWs.runtimeOptions,
      runId: 'run-handoff-resume',
      sandbox: createMockSandbox(session2Handler, oracleExec),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_pragma' },
        { path: 'src/engine.c', symbolName: 'engine_host' },
      ]),
    });

    const res2 = await runtime2.resume({ until: 'verified' });
    expect(res2.status).toBe('stopped');
    expect(session2WaveCalls).toBe(0);
    expect(session2SerialCalls).toBe(1);
    expect(session2SerialSawMergedEdit).toBe(true);

    const ledgerEnd = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledgerEnd.loadStage4PendingHandoff(0, 'verified')).toBeUndefined();
    } finally {
      ledgerEnd.close();
    }
  });

  it('does not serialize the next wave when workers leave ordinary unresolvedFindingIds without ownership blockedFindings', async () => {
    const root = await makeTempDir('wave-ordinary-unresolved');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-ordinary-unresolved',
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

    let waveWorkerCalls = 0;
    let serialResolverCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialResolverCalls += 1;
          return { json: { status: 'failed', summary: 'unexpected serial', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        }
        waveWorkerCalls += 1;
        if (req.prompt.includes('`unit:u1`')) {
          const cur = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const next = cur.includes('ALPHA_PART1') ? '// ALPHA_PART1 ALPHA_PART2\npub fn run_u1() -> i32 { 1 }\n' : '// ALPHA_PART1\npub fn run_u1() -> i32 { 1 }\n';
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', next);
          return {
            json: {
              status: 'completed',
              summary: cur.includes('ALPHA_PART1') ? 'Finished alpha' : 'Fixed first half of alpha; remaining work is local',
              resolvedFindingIds: [],
              unresolvedFindingIds: cur.includes('ALPHA_PART1') ? [] : ['oracle-verify:verify:alpha2', 'oracle-verify:verify:alpha3'],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }
        const cur = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const next = cur.includes('BETA_PART1') ? '// BETA_PART1 BETA_PART2\npub fn run_u2() -> i32 { 2 }\n' : '// BETA_PART1\npub fn run_u2() -> i32 { 2 }\n';
        await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', next);
        return {
          json: {
            status: 'completed',
            summary: cur.includes('BETA_PART1') ? 'Finished beta' : 'Fixed first half of beta; remaining work is local',
            resolvedFindingIds: [],
            unresolvedFindingIds: cur.includes('BETA_PART1') ? [] : ['oracle-verify:verify:beta2', 'oracle-verify:verify:beta3'],
            modifiedFiles: ['crates/u2/src/impl_u2.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const findings: GateFinding[] = [];
        if (!u1.includes('ALPHA_PART1')) findings.push(oracleFinding('alpha1', 'crates/u1/src/impl_u1.rs', 'a1'));
        if (!u1.includes('ALPHA_PART2')) {
          findings.push(
            oracleFinding('alpha2', 'crates/u1/src/impl_u1.rs', 'a2'),
            oracleFinding('alpha3', 'crates/u1/src/impl_u1.rs', 'a3'),
          );
        }
        if (!u2.includes('BETA_PART1')) findings.push(oracleFinding('beta1', 'crates/u2/src/impl_u2.rs', 'b1'));
        if (!u2.includes('BETA_PART2')) {
          findings.push(
            oracleFinding('beta2', 'crates/u2/src/impl_u2.rs', 'b2'),
            oracleFinding('beta3', 'crates/u2/src/impl_u2.rs', 'b3'),
          );
        }
        if (findings.length > 0) {
          return oracleFailure(findings);
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-ordinary-unresolved',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    // Both Round 1 and Round 2 ran as parallel waves (2 workers each = 4), with 0 serial fallbacks!
    expect(waveWorkerCalls).toBe(4);
    expect(serialResolverCalls).toBe(0);
  });
});
