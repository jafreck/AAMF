import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AamfRuntime, filterFindingsForCluster, partitionStage4FailureClusters, resolveClusterPathBoundaries } from '../../../src/pipeline/index.js';
import { isPureTimeoutOracleFailure } from '../../../src/verification/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { parseMigrationSpec, type CompilationUnitSpec, type GateFinding, type GateResult } from '../../../src/spec/index.js';
import { oracleFailure, oracleFinding } from '../../helpers/oracle-report.js';
import { MockBackendAdapter, createFakeSourceIndexService, createMockSandbox, createStage4WavesHarness, makeStandardAgentHandler, writeTargetFile } from '../../helpers/stage4-waves-harness.js';

const { DISK_ROOT, fakeWs, makeTempDir, cleanup } = createStage4WavesHarness('stage4-wave-merge-and-isolation');

afterAll(async () => {
  await cleanup();
});

describe('Stage 4: Wave Telemetry Spans, Path Isolation & Pipelined Merges', () => {
  it('records stage4-wave parent span, K stage4-wave-worker child spans, and stage4-wave-merge child span with merged/conflicted/regressed/no-edits outcomes in run.db', async () => {
    const root = await makeTempDir('parallel-wave-spans');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-wave-spans',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 4, stage4ParallelWidth: 4 },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          if (req.prompt.includes('`paths:["verification/alpha.json"]`')) {
            // Cluster 1 -> merged cleanly
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Fixed alpha cleanly',
                resolvedFindingIds: ['alpha'],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/u1/src/impl_u1.rs'],
              },
            };
          }
          if (req.prompt.includes('`paths:["verification/beta.json"]`')) {
            // Cluster 2 -> edits same line in impl_u1.rs -> conflicted on 3-way merge
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// BETA_CONFLICT\npub fn run_u1() -> i32 { 99 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 99); } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Conflicting beta patch',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/u1/src/impl_u1.rs'],
              },
            };
          }
          if (req.prompt.includes('`unit:u2`')) {
            // Cluster 3 -> disjoint file but fails deterministic tests -> regressed
            await writeTargetFile(
              req.cwd,
              'crates/u2/src/impl_u2.rs',
              '// GAMMA_REGRESSION BREAKS_TESTS\npub fn run_u2() -> i32 { 0 }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Gamma edit that regresses tests',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/u2/src/impl_u2.rs'],
              },
            };
          }
          // Cluster 4 (`delta`) -> makes no edits -> no-edits
          return {
            json: {
              status: 'completed',
              summary: 'Investigated delta, no edits needed',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }

        // Simulate merge-resolution agent failing to reconcile beta/gamma so bounded failure paths record conflicted/regressed cleanly
        if (req.prompt.includes('Stage 4 Merge-Resolution Mode')) {
          return {
            json: {
              status: 'failed',
              summary: 'Could not reconcile conflict/regression in merge-resolution',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }

        // Serial follow-up resolves everything so Stage 4 completes
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// ALPHA_FIXED BETA_FIXED GAMMA_FIXED DELTA_FIXED\npub fn run_u1() -> i32 { 42 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 42); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Resolved remaining clusters serially',
            resolvedFindingIds: ['beta', 'gamma', 'delta'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-test') {
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        if (u2.includes('BREAKS_TESTS')) {
          return { exitCode: 1, stdout: 'test result: FAILED. 0 passed; 1 failed;\n', stderr: 'u2 regressed', durationMs: 1, timedOut: false };
        }
        return undefined;
      }
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const failures: GateFinding[] = [];
        // Alpha and beta have disjoint claims but intentionally edit the same unclaimed file.
        if (!u1.includes('ALPHA_FIXED')) failures.push(oracleFinding('alpha1', 'verification/alpha.json', 'alpha err'));
        if (!u1.includes('BETA_FIXED')) failures.push(oracleFinding('beta1', 'verification/beta.json', 'beta err'));
        if (!u1.includes('GAMMA_FIXED')) failures.push(oracleFinding('gamma1', 'crates/u2/src/impl_u2.rs', 'gamma err'));
        if (!u1.includes('DELTA_FIXED')) failures.push(oracleFinding('delta1', 'verification/delta.json', 'delta err'));
        if (failures.length > 0) {
          return oracleFailure(failures);
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wave-spans',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const s4Spans = ledger.listSpans({ stage: 4 });
      const waveSpans = s4Spans.filter((s) => s.kind === 'stage4-wave');
      expect(waveSpans).toHaveLength(1);
      const waveSpan = waveSpans[0]!;
      expect(waveSpan.status).toBe('ok');
      expect(waveSpan.meta?.['clusterCount']).toBe(4);

      const workerSpans = s4Spans.filter(
        (s) => s.kind === 'stage4-wave-worker' && s.parentSpanId === waveSpan.spanId,
      );
      expect(workerSpans).toHaveLength(4);
      for (const ws of workerSpans) {
        expect(ws.status).toBe('ok');
        expect(typeof ws.meta?.['clusterId']).toBe('string');
        expect(ledger.listInvocations({ spanId: ws.spanId })).toEqual(
          expect.arrayContaining([expect.objectContaining({ spanId: ws.spanId, role: 'resolver' })]),
        );
        expect(Array.isArray(ws.meta?.['families'])).toBe(true);
        expect(ws.meta?.['itemCount']).toBe(1);
      }

      const mergeSpans = s4Spans.filter(
        (s) => s.kind === 'stage4-wave-merge' && s.parentSpanId === waveSpan.spanId,
      );
      expect(mergeSpans).toHaveLength(1);
      const mergeMeta = mergeSpans[0]!.meta!;
      expect(mergeMeta['promotedCount']).toBe(1);
      expect(mergeMeta['skippedCount']).toBe(2);
      expect(mergeMeta['noEditCount']).toBe(1);
      const outcomes = mergeMeta['outcomes'] as Array<{ label: string; status: string }>;
      expect(outcomes).toHaveLength(4);
      const statusByLabel = new Map(outcomes.map((o) => [o.label, o.status]));
      expect(statusByLabel.get('paths:["verification/alpha.json"]')).toBe('merged');
      expect(statusByLabel.get('paths:["verification/beta.json"]')).toBe('conflicted');
      expect(statusByLabel.get('u2')).toBe('regressed');
      expect(statusByLabel.get('paths:["verification/delta.json"]')).toBe('no-edits');
    } finally {
      ledger.close();
    }
  });

  it('enforces sibling-unit path isolation, merges non-conflicting shared-file edits, and scopes worker prompts to cluster findings', async () => {
    // Unit-level checks for path boundaries & finding filtering
    const sampleUnits: CompilationUnitSpec[] = [
      { id: 'capi', name: 'CAPI', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: ['engine'] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];
    const sampleAuditGate: GateResult = {
      gateName: 'verified-cross-unit-audit',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [
        { id: 'f-capi-1', severity: 'critical', category: 'abi', filePath: 'crates/capi/src/a.rs', line: 10, message: 'capi 1' },
        { id: 'f-capi-2', severity: 'critical', category: 'abi', filePath: 'crates/capi/src/b.rs', line: 20, message: 'capi 2' },
        { id: 'f-eng-1', severity: 'critical', category: 'wiring', filePath: 'crates/engine/src/x.rs', line: 30, message: 'engine 1' },
        { id: 'f-eng-2', severity: 'critical', category: 'wiring', filePath: 'crates/engine/src/y.rs', line: 40, message: 'engine 2' },
      ],
      evidence: { gateKind: 'semantic-audit' },
    };
    const part = partitionStage4FailureClusters({
      results: [sampleAuditGate],
      maxClusters: 2,
      units: sampleUnits,
    });
    expect(part.clusters).toHaveLength(2);
    const bounds = resolveClusterPathBoundaries(part.clusters, sampleUnits);
    const capiCluster = part.clusters.find((c) => c.targetUnits.includes('capi'))!;
    const engineCluster = part.clusters.find((c) => c.targetUnits.includes('engine'))!;
    expect(bounds.get(capiCluster.clusterIndex)).toEqual({
      ownedPaths: ['crates/capi'],
      siblingOwnedPaths: ['crates/engine'],
    });
    const literalUnits = [
      { ...sampleUnits[0]!, targetPath: 'crates/engine' },
      { ...sampleUnits[1]!, targetPath: ' crates\\engine' },
    ];
    const literalBounds = resolveClusterPathBoundaries(
      part.clusters.map((cluster) => ({ ...cluster, items: [] })),
      literalUnits,
    );
    expect(literalBounds.get(capiCluster.clusterIndex)).toEqual({
      ownedPaths: ['crates/engine'],
      siblingOwnedPaths: [' crates/engine'],
    });
    expect(
      filterFindingsForCluster(sampleAuditGate.findings, capiCluster, ['crates/capi']).map((f) => f.id),
    ).toEqual(['f-capi-1', 'f-capi-2']);
    expect(
      filterFindingsForCluster(sampleAuditGate.findings, engineCluster, ['crates/engine']).map((f) => f.id),
    ).toEqual(['f-eng-1', 'f-eng-2']);

    // End-to-end wave check:
    // - Cluster 0 (`u1`): stays inside crates/u1 + edits line 1 of shared file `shared.rs`
    // - Cluster 1 (`u2`): violates sibling boundary by editing `crates/u1/src/trespass.rs` -> rejected!
    // - Cluster 2 (`gamma`): edits line 9 (non-conflicting hunk!) of `shared.rs` -> rejected by same-file overlap guard!
    const root = await makeTempDir('wave-isolation-guards');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');
    await writeFile(
      join(sourceDir, 'shared.txt'),
      'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\n',
    );

    const spec = parseMigrationSpec({
      projectName: 'stage4-isolation-guards',
      source: {
        path: sourceDir,
        language: 'c',
        assets: [
          { path: 'shared.txt', kind: 'asset', role: 'deliverable', targetPath: 'shared.txt' },
        ],
      },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 4, stage4ParallelWidth: 3 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let sawSiblingWarningInU2Prompt = false;
    let sawU1OnlyFindingsInU1Prompt = false;
    let sawLintCommandInWavePrompt = false;

    const handler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        const unitId = req.unitId ?? 'u1';
        const targetFile = `crates/${unitId}/src/impl_${unitId}.rs`;
        await writeTargetFile(
          req.cwd,
          targetFile,
          `// INITIAL_${unitId.toUpperCase()}\npub fn run_${unitId}() -> i32 { 1 }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Impl ${unitId}`,
            taskId: req.taskId!,
            implementedFiles: [targetFile],
            testFiles: [targetFile],
            dischargedPlaceholders: [],
          },
        };
      },
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          if (req.prompt.includes('`mock-lint`')) {
            sawLintCommandInWavePrompt = true;
          }
          const assignmentSection =
            req.prompt.split('### Assigned Cluster ')[1]?.split('\n\n### ')[0] ?? '';
          if (req.prompt.includes('`unit:u1`')) {
            // Cluster 0 (u1) assignment must contain u1 findings and NOT u2's finding
            if (
              assignmentSection.includes('u1 finding 1')
              && !assignmentSection.includes('u2 finding 1')
            ) {
              sawU1OnlyFindingsInU1Prompt = true;
            }
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// U1_CLEAN\npub fn run_u1() -> i32 { 1 }\n');
            await writeTargetFile(req.cwd, 'shared.txt', 'LINE1_BY_U1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\n');
          } else if (req.prompt.includes('`unit:u2`')) {
            if (req.prompt.includes('DO NOT EDIT:** `crates/u1`')) {
              sawSiblingWarningInU2Prompt = true;
            }
            // Deliberately trespass into sibling-owned crates/u1
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// U2_CLEAN\npub fn run_u2() -> i32 { 1 }\n');
            await writeTargetFile(req.cwd, 'crates/u1/src/trespass.rs', '// BAD_TRESPASS\n');
          } else {
            // Gamma edits line 9 of shared.txt (textually non-conflicting with u1's line 1 edit!)
            await writeTargetFile(req.cwd, 'shared.txt', 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nGAMMA_CLEAN\n');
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

        // Round 2 follow-up: verify sibling trespass was rejected while gamma's non-conflicting 3-way merge WAS preserved!
        const trespass = await readFile(join(req.cwd, 'crates/u1/src/trespass.rs'), 'utf-8').catch(() => '');
        const shared = await readFile(join(req.cwd, 'shared.txt'), 'utf-8');
        expect(trespass).toBe('');
        expect(shared).toContain('LINE1_BY_U1');
        expect(shared).toContain('GAMMA_CLEAN');

        await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// U2_CLEAN\npub fn run_u2() -> i32 { 1 }\n');
        return {
          json: {
            status: 'completed',
            summary: 'fixed remaining u2 serially',
            resolvedFindingIds: ['crates/u2/src/impl_u2.rs:1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u2/src/impl_u2.rs'],
          },
        };
      },
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wave-isolation-guards',
      sandbox: createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
          const shared = await readFile(join(req.cwd, 'shared.txt'), 'utf-8').catch(() => '');
          const findings: GateFinding[] = [];
          if (!u1.includes('U1_CLEAN')) {
            findings.push(
              oracleFinding('u1-1', 'crates/u1/src/impl_u1.rs', 'u1 finding 1'),
              oracleFinding('u1-2', 'crates/u1/src/impl_u1.rs', 'u1 finding 2'),
            );
          }
          if (!u2.includes('U2_CLEAN')) {
            findings.push(oracleFinding('u2-1', 'crates/u2/src/impl_u2.rs', 'u2 finding 1'));
          }
          if (!shared.includes('GAMMA_CLEAN')) {
            findings.push(oracleFinding('gamma-1', 'verification/gamma.json', 'gamma finding 1'));
          }
          if (findings.length > 0) {
            return oracleFailure(findings);
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      }),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(sawSiblingWarningInU2Prompt).toBe(true);
    expect(sawU1OnlyFindingsInU1Prompt).toBe(true);
    expect(sawLintCommandInWavePrompt).toBe(true);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const mergeSpan = ledger.listSpans({ stage: 4 }).find((s) => s.kind === 'stage4-wave-merge');
      expect(mergeSpan).toBeDefined();
      const outcomes = mergeSpan!.meta?.['outcomes'] as Array<{ label: string; status: string; error?: string }>;
      const byLabel = new Map(outcomes.map((o) => [o.label, o]));
      expect(byLabel.get('u1')?.status).toBe('merged');
      expect(byLabel.get('u2')?.status).toBe('conflicted');
      expect(byLabel.get('u2')?.error).toContain('Out-of-scope sibling path');
      expect(byLabel.get('paths:["verification/gamma.json"]')?.status).toBe('merged');
    } finally {
      ledger.close();
    }
  });

  it('pipelines in-order wave merges while later straggler workers are still running, and retries transient pure-timeout oracle failures once', async () => {
    // Unit check for isPureTimeoutOracleFailure
    const pureTimeoutGate: GateResult = {
      gateName: 'oracle-verify',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 42_000,
      findings: [{ id: 'o1', severity: 'critical', category: 'oracle-command-timeout', message: 'timeout' }],
      evidence: { gateKind: 'oracle', stderr: '  [TCL FAIL] sort3.test (errors=1/0): timed out after 40000ms' },
    };
    const mixedGate: GateResult = {
      ...pureTimeoutGate,
      findings: [...pureTimeoutGate.findings, { id: 'mismatch', severity: 'critical', category: 'oracle', message: 'mismatch' }],
      evidence: {
        gateKind: 'oracle',
        stderr: [
          '  [TCL FAIL] sort3.test (errors=1/0): timed out after 40000ms',
          '  [TCL FAIL] alter.test (errors=1/2): ! alter-1.1 expected [ok] got [err]',
        ].join('\n'),
      },
    };
    expect(isPureTimeoutOracleFailure(pureTimeoutGate)).toBe(true);
    expect(isPureTimeoutOracleFailure(mixedGate)).toBe(false);
    expect(isPureTimeoutOracleFailure({ ...pureTimeoutGate, findings: [mixedGate.findings[1]!] })).toBe(false);

    // Part A: Transient pure-timeout oracle failure recovers via single retry with zero resolver calls
    {
      const root = await makeTempDir('oracle-timeout-retry');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-timeout-retry',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle', timeoutMs: 300_000 },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 3, stage4ParallelWidth: 1 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];

      let oracleAttempts = 0;
      let resolverCalls = 0;
      const handler = makeStandardAgentHandler(units, {
        resolver: async () => {
          resolverCalls += 1;
          return { json: { status: 'completed', summary: 'unexpected', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        },
      });
      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          oracleAttempts += 1;
          if (oracleAttempts === 1) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: '  [TCL FAIL] sort3.test (errors=1/0): timed out after 40000ms',
              durationMs: 100,
              timedOut: true,
            };
          }
          return { exitCode: 0, stdout: 'oracle passed on retry\n', stderr: '', durationMs: 100, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-timeout-retry',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('stopped');
      expect(oracleAttempts).toBe(2);
      expect(resolverCalls).toBe(0);
    }

    // Part B: Pipelined merge starts cluster 0 merge verification while cluster 1 worker is still blocked
    {
      const root = await makeTempDir('pipelined-wave-merge');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
      await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-pipelined-merge',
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

      let releaseStraggler!: () => void;
      const stragglerGate = new Promise<void>((resolve) => {
        releaseStraggler = resolve;
      });
      let cluster0MergeStartedBeforeStragglerFinished = false;
      let stragglerFinished = false;

      const handler = makeStandardAgentHandler(units, {
        resolver: async (req) => {
          if (req.prompt.includes('`unit:u1`')) {
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n');
            return { json: { status: 'completed', summary: 'fast cluster 0', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] } };
          }
          // Cluster 1 waits until Cluster 0's merge verification has already started!
          await Promise.race([
            stragglerGate,
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Pipelined merge deadlocked waiting for straggler')), 5_000),
            ),
          ]);
          stragglerFinished = true;
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n');
          return { json: { status: 'completed', summary: 'slow cluster 1', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u2/src/impl_u2.rs'] } };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'mock-build' && req.cwd.includes('stage4-wave-check-')) {
          if (!stragglerFinished) {
            cluster0MergeStartedBeforeStragglerFinished = true;
            releaseStraggler();
          }
        }
        if (req.command === 'verify-oracle') {
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
          const missing: GateFinding[] = [];
          if (!u1.includes('ALPHA_FIXED')) {
            missing.push(
              oracleFinding('alpha1', 'crates/u1/src/impl_u1.rs', 'a1'),
              oracleFinding('alpha2', 'crates/u1/src/impl_u1.rs', 'a2'),
            );
          }
          if (!u2.includes('BETA_FIXED')) {
            missing.push(
              oracleFinding('beta1', 'crates/u2/src/impl_u2.rs', 'b1'),
              oracleFinding('beta2', 'crates/u2/src/impl_u2.rs', 'b2'),
            );
          }
          if (missing.length > 0) return oracleFailure(missing);
          return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-pipelined-merge',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [
          { path: 'src/alpha.c', symbolName: 'alpha' },
          { path: 'src/beta.c', symbolName: 'beta' },
        ]),
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('stopped');
      expect(cluster0MergeStartedBeforeStragglerFinished).toBe(true);
    }
  });

  it('delivers shared Layer 2 charter/patterns/architecture and full per-cluster findings (>25 total) without global truncation to Stage 4 wave workers and workspace-seam auditor', async () => {
    const root = await makeTempDir('stage4-layer2-and-full-findings', DISK_ROOT);
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-layer2-findings',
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
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: ['u1'], isPublicBoundary: true },
    ];

    const waveWorkerLayer2s: string[] = [];
    const waveFindingCounts = new Map<string, number>();
    let workspaceSeamSawLayer2 = false;
    let workspaceSeamSawDischargedSourceOb = false;
    let u1SawLastSuggestedFix = false;
    let u2SawLastSuggestedFix = false;

    const handler = makeStandardAgentHandler(units, {
      architect: async () => ({
        json: {
          status: 'completed',
          summary: 'Arch with charter & patterns',
          outputFiles: [],
          units,
          charter: '## Charter Contract\nUse CHARTER_INVARIANT_MARKER across all units.',
          patterns: '## Patterns Guide\nAlways apply PATTERNS_INVARIANT_MARKER.',
          boundaryContracts: [{ unitId: 'u2', contract: 'BOUNDARY_CONTRACT_MARKER', sharedTypes: ['SharedVal'] }],
          ownershipSketch: {},
        },
      }),
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['run'] },
              findings: [],
            },
          };
        }
        if (req.prompt.includes('workspace-seam')) {
          if (
            req.prompt.includes('CHARTER_INVARIANT_MARKER')
            && req.prompt.includes('PATTERNS_INVARIANT_MARKER')
            && req.prompt.includes('BOUNDARY_CONTRACT_MARKER')
          ) {
            workspaceSeamSawLayer2 = true;
          }
          if (req.prompt.includes('source-file, discharged')) {
            workspaceSeamSawDischargedSourceOb = true;
          }
          return {
            json: { status: 'completed', summary: 'ws clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['run'] }, findings: [] },
          };
        }
        return {
          json: { status: 'completed', summary: 'u2 clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/u2/src/impl_u2.rs', 'crates/u2/src/lib.rs'], checkedSymbols: ['run_u2'] }, findings: [] },
        };
      },
      resolver: async (req) => {
        const layers = req.prompt.split('\n\n---\n\n');
        // Layer 1 + Layer 2 + Layer 3 => 3 layers!
        expect(layers).toHaveLength(3);
        const layer2 = layers[1]!;
        expect(layer2).toContain('CHARTER_INVARIANT_MARKER');
        expect(layer2).toContain('PATTERNS_INVARIANT_MARKER');
        expect(layer2).toContain('BOUNDARY_CONTRACT_MARKER');
        expect(layer2).toContain('`u1` (Alpha) at `crates/u1`');
        expect(layer2).toContain('`u2` (Beta) at `crates/u2`');
        expect(layer2).not.toContain('src/alpha.c');
        waveWorkerLayer2s.push(layer2);

        const assignmentSection =
          req.prompt.split('### Assigned Cluster ')[1]?.split('\n\n### ')[0] ?? '';
        const itemCount = assignmentSection
          .split('\n')
          .filter((l) => l.startsWith('  - `crates/')).length;

        if (req.prompt.includes('`unit:u1`')) {
          waveFindingCounts.set('u1', itemCount);
          if (assignmentSection.includes('U1_FIX_HINT_')) u1SawLastSuggestedFix = true;
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// U1_ALL_16_FIXED\npub fn run_u1() -> i32 { 1 }\n');
        } else {
          waveFindingCounts.set('u2', itemCount);
          if (assignmentSection.includes('U2_FIX_HINT_16')) u2SawLastSuggestedFix = true;
          expect(assignmentSection).not.toContain('u1 defect #');
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// U2_ALL_16_FIXED\npub fn run_u2() -> i32 { 2 }\n');
        }
        return {
          json: {
            status: 'completed',
            summary: 'fixed all cluster findings',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-layer2-full-findings',
      sandbox: createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
          const findings: GateFinding[] = [];
          if (!u1.includes('U1_ALL_16_FIXED')) {
            for (let i = 1; i <= 260; i++) {
              const path = 'crates/u1/src/impl_u1.rs';
              findings.push({ ...oracleFinding(`u1-${i}`, path, `u1 defect #${i} U1_FIX_HINT_${i}`), filePath: path, line: i });
            }
          }
          if (!u2.includes('U2_ALL_16_FIXED')) {
            for (let i = 1; i <= 16; i++) {
              const path = 'crates/u2/src/impl_u2.rs';
              findings.push({ ...oracleFinding(`u2-${i}`, path, `u2 defect #${i} U2_FIX_HINT_${i}`), filePath: path, line: i });
            }
          }
          if (findings.length > 0) {
            return oracleFailure(findings);
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      }),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(workspaceSeamSawLayer2).toBe(true);
    expect(workspaceSeamSawDischargedSourceOb).toBe(false);
    // Both concurrent wave workers received byte-identical Layer 2 for KV-cache sharing
    expect(waveWorkerLayer2s).toHaveLength(2);
    expect(waveWorkerLayer2s[0]).toBe(waveWorkerLayer2s[1]);
    // u1 (260 critical findings) is bounded cleanly at 30 per cluster while u2 (16 major findings)
    // is NEVER starved by u1's 260 critical findings and receives all 16 with suggestedFix!
    expect(waveFindingCounts.get('u1')).toBe(30);
    expect(waveFindingCounts.get('u2')).toBe(16);
    expect(u1SawLastSuggestedFix).toBe(true);
    expect(u2SawLastSuggestedFix).toBe(true);

    // Edge case: filterFindingsForCluster never leaks sibling-owned findings on empty match
    const siblingOnlyFindings = [
      { id: 'sib-1', severity: 'critical' as const, category: 'parity', filePath: 'crates/u1/src/a.rs', message: 'u1 only 1' },
      { id: 'sib-2', severity: 'critical' as const, category: 'parity', filePath: 'crates/u1/src/b.rs', message: 'u1 only 2' },
    ];
    const u2Cluster = {
      clusterIndex: 1,
      clusterId: 'cluster-2',
      label: 'u2',
      families: ['unit:u2'],
      targetUnits: ['u2'],
      items: [{ gateName: 'audit', subject: 'crates/u2/src/missing.rs', family: 'unit:u2', targetUnit: 'u2', reason: 'unmatched', rawLine: 'unmatched' }],
      summary: 'u2',
    };
    expect(
      filterFindingsForCluster(siblingOnlyFindings, u2Cluster, ['crates/u2'], ['crates/u1']),
    ).toEqual([]);
    // Unscoped coarse finding (no filePath) is still preserved in fallback while sibling-owned findings are excluded
    const mixedFallback = [
      ...siblingOnlyFindings,
      { id: 'coarse-oracle', severity: 'critical' as const, category: 'oracle', message: 'oracle failed' },
    ];
    expect(
      filterFindingsForCluster(mixedFallback, u2Cluster, ['crates/u2'], ['crates/u1']).map((f) => f.id),
    ).toEqual(['coarse-oracle']);
  });
});
