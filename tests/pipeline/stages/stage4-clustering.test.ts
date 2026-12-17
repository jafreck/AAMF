import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AamfRuntime, areDeterministicGatesPassing, buildStage4FailureManifestJson, formatStage4FailureSummaryMarkdown, partitionStage4FailureClusters } from '../../../src/pipeline/index.js';
import { deriveGenericFamilyStem } from '../../../src/verification/index.js';
import { parseMigrationSpec, type CompilationUnitSpec, type GateResult } from '../../../src/spec/index.js';
import { MockBackendAdapter, createFakeSourceIndexService, createMockSandbox, createStage4WavesHarness, makeStandardAgentHandler, writeTargetFile } from '../../helpers/stage4-waves-harness.js';

const { fakeWs, makeTempDir, cleanup } = createStage4WavesHarness('stage4-clustering');

afterAll(async () => {
  await cleanup();
});

describe('Stage 4: Failure Clustering, Manifest Formatting & Serial Fallback', () => {
  it('derives generic subsystem/family stems without domain hardcoding', () => {
    expect(deriveGenericFamilyStem('alter2.test')).toBe('alter');
    expect(deriveGenericFamilyStem('fts3aa.test')).toBe('fts3');
    expect(deriveGenericFamilyStem('fts5simple.test')).toBe('fts5');
    expect(deriveGenericFamilyStem('window1.test')).toBe('window');
    expect(deriveGenericFamilyStem('json101.test')).toBe('json');
    expect(deriveGenericFamilyStem('crates/parser/src/expr.rs')).toBe('parser');
    expect(deriveGenericFamilyStem('test_lexer_numbers.py')).toBe('lexer');
    expect(deriveGenericFamilyStem('http2client_test.go')).toBe('http2');
  });

  it('detects dominant global blockers (>60% same normalized reason) and falls back to serial', () => {
    const oracleGate: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'oracle failed' }],
      evidence: {
        gateKind: 'oracle',
        outputs: {
          differential: {
            exitCode: 1,
            stdout: '',
            stderr: [
              '  [TCL FAIL] alter.test (errors=1/10): EPERM opening /tmp/db-111/test.db',
              '  [TCL FAIL] btree01.test (errors=1/12): EPERM opening /tmp/db-222/test.db',
              '  [TCL FAIL] fts5aa.test (errors=1/8): EPERM opening /tmp/db-333/test.db',
              '  [TCL FAIL] window1.test (errors=1/5): EPERM opening /tmp/db-444/test.db',
              '  [TCL FAIL] json101.test (errors=2/6): ! json-1.1 expected [1] got [0]',
            ].join('\n'),
          },
        },
      },
    };

    const partition = partitionStage4FailureClusters({
      results: [oracleGate],
      maxClusters: 3,
    });
    expect(partition.clusters).toEqual([]);
    expect(partition.fallbackReason).toBe('dominant-global-blocker');
    expect(partition.dominantBlocker?.count).toBe(4);
    expect(partition.dominantBlocker?.ratio).toBeCloseTo(0.8, 2);

    const md = formatStage4FailureSummaryMarkdown(partition, [oracleGate]);
    expect(md).toContain('Dominant global blocker detected');
  });

  it('canonicalizes detailed and overflow timeout reasons so 45/45 timeouts across 5 families trigger dominant-global-blocker serial fallback', () => {
    const familyNames = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    const detailedLines: string[] = [];
    const overflowSubjects: string[] = [];
    for (const fam of familyNames) {
      for (let i = 1; i <= 5; i++) {
        detailedLines.push(
          `  [TCL FAIL] ${fam}0${i}.test (errors=1/1): timed out after 20000ms`,
        );
      }
      for (let i = 6; i <= 9; i++) {
        overflowSubjects.push(`${fam}0${i}.test`);
      }
    }

    const oracleGate: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'd'.repeat(40),
      durationMs: 30,
      findings: [{ id: 'o-timeout', severity: 'critical', category: 'oracle', message: '45 tests timed out' }],
      evidence: {
        gateKind: 'oracle',
        stderr: [
          ...detailedLines,
          '  Grouped failing files (45 total):',
          `    Timed out (20): ${overflowSubjects.join(', ')}`,
        ].join('\n'),
      },
    };

    const partition = partitionStage4FailureClusters({
      results: [oracleGate],
      maxClusters: 4,
    });
    expect(partition.totalItems).toBe(45);
    expect(partition.families).toHaveLength(5);
    expect(partition.clusters).toEqual([]);
    expect(partition.fallbackReason).toBe('dominant-global-blocker');
    expect(partition.dominantBlocker).toEqual({
      reason: 'timed out',
      count: 45,
      totalReasoned: 45,
      ratio: 1,
    });
  });

  it('unifies btree.test and btree01.test..btree03.test into a single unit:btree family when unit id "btree" exists', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'btree', name: 'BTree', targetPath: 'crates/btree', sourceFiles: ['src/btree.c'], dependsOn: [] },
    ];
    const oracleGate: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'e'.repeat(40),
      durationMs: 12,
      findings: [{ id: 'o-btree', severity: 'critical', category: 'oracle', message: 'btree failures' }],
      evidence: {
        gateKind: 'oracle',
        stderr: [
          '  [TCL FAIL] btree.test (errors=1/5): ! btree-1.1 root split mismatch',
          '  [TCL FAIL] btree01.test (errors=1/5): ! btree01-2.1 interior cell order',
          '  [TCL FAIL] btree02.test (errors=1/5): ! btree02-3.4 overflow chain truncated',
          '  [TCL FAIL] btree03.test (errors=1/5): ! btree03-4.2 cursor delete reseek',
        ].join('\n'),
      },
    };

    const partition = partitionStage4FailureClusters({
      results: [oracleGate],
      maxClusters: 3,
      units,
    });
    expect(partition.totalItems).toBe(4);
    expect(partition.families).toHaveLength(1);
    expect(partition.families[0]?.family).toBe('unit:btree');
    expect(partition.families[0]?.targetUnits).toEqual(['btree']);
    expect(partition.families[0]?.count).toBe(4);
    expect(partition.clusters).toEqual([]);
    expect(partition.fallbackReason).toBe('too-few-families');
  });

  it('falls back to serial when fewer than 4 items, fewer than 2 families, or width < 2', () => {
    const makeGate = (stderr: string): GateResult => ({
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'b'.repeat(40),
      durationMs: 5,
      findings: [{ id: 'f1', severity: 'critical', category: 'oracle', message: 'failed' }],
      evidence: { gateKind: 'oracle', stderr },
    });

    const tooFew = partitionStage4FailureClusters({
      results: [
        makeGate('[TEST FAIL] alpha1.test: mismatch A\n[TEST FAIL] beta1.test: mismatch B\n[TEST FAIL] gamma1.test: mismatch C'),
      ],
      maxClusters: 3,
    });
    expect(tooFew.clusters).toEqual([]);
    expect(tooFew.fallbackReason).toBe('too-few-items');

    const oneFamily = partitionStage4FailureClusters({
      results: [
        makeGate([
          '[TEST FAIL] parser1.test: bad token 1',
          '[TEST FAIL] parser2.test: bad token 2',
          '[TEST FAIL] parser3.test: bad token 3',
          '[TEST FAIL] parser4.test: bad token 4',
        ].join('\n')),
      ],
      maxClusters: 3,
    });
    expect(oneFamily.clusters).toEqual([]);
    expect(oneFamily.fallbackReason).toBe('too-few-families');

    const widthOne = partitionStage4FailureClusters({
      results: [
        makeGate([
          'FAILED alpha_a.spec: err a',
          'FAILED alpha_b.spec: err b',
          'FAILED beta_a.spec: err c',
          'FAILED beta_b.spec: err d',
        ].join('\n')),
      ],
      maxClusters: 1,
    });
    expect(widthOne.clusters).toEqual([]);
    expect(widthOne.fallbackReason).toBe('width-below-two');
  });

  it('partitions multi-family failures (including overflow grouped lists) into balanced disjoint clusters', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'parser', name: 'Parser', targetPath: 'crates/parser', sourceFiles: ['src/p.c'], dependsOn: [] },
      { id: 'storage', name: 'Storage', targetPath: 'crates/storage', sourceFiles: ['src/s.c'], dependsOn: [] },
    ];
    const oracleGate: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'c'.repeat(40),
      durationMs: 20,
      findings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'multi-family diff' }],
      evidence: {
        gateKind: 'oracle',
        stderr: [
          '  [TCL FAIL] alter.test (errors=2/10): ! alter-1.1 expected [ok] got [err]',
          '  [TCL FAIL] alter2.test (errors=1/8): ! alter-2.3 expected [1] got [0]',
          '  [TCL FAIL] fts5aa.test (errors=4/20): ! fts5-1.2 missing match',
          '  [TCL FAIL] window1.test (errors=1/5): ! win-1.1 wrong frame',
          '  test crates/storage/src/page.rs ... FAILED',
          '  --- FAIL: TestCodecEncode',
          '  Grouped failing files (8 total):',
          '    fts5* (3): fts5aa.test, fts5ab.test, fts5ac.test',
          '    window* (2): window1.test, window2.test',
        ].join('\n'),
      },
    };

    const partition = partitionStage4FailureClusters({
      results: [oracleGate],
      maxClusters: 3,
      units,
    });

    expect(partition.fallbackReason).toBeUndefined();
    expect(partition.clusters).toHaveLength(3);
    // Overflow subjects fts5ab.test, fts5ac.test, window2.test were captured without distorting global blocker
    expect(partition.totalItems).toBe(9);
    // Clusters are strictly disjoint by family
    const seenFamilies = new Set<string>();
    for (const c of partition.clusters) {
      expect(c.items.length).toBeGreaterThanOrEqual(2);
      for (const f of c.families) {
        expect(seenFamilies.has(f)).toBe(false);
        seenFamilies.add(f);
      }
    }
    expect(seenFamilies.has('unit:storage')).toBe(true);
    expect(seenFamilies.has('fts5')).toBe(true);

    const md = formatStage4FailureSummaryMarkdown(partition, [oracleGate]);
    expect(md).toContain('## Failures by Family');
    expect(md).toContain('## Planned Parallel Wave Clusters');
    const json = buildStage4FailureManifestJson(partition, [oracleGate]);
    expect(json['totalItems']).toBe(9);
    expect(Array.isArray(json['clusters'])).toBe(true);
  });

  it('checks deterministic gate status accurately', () => {
    const passBuild: GateResult = {
      gateName: 'verified-build',
      tier: 3,
      passed: true,
      treeOid: 'a'.repeat(40),
      durationMs: 1,
      findings: [],
      evidence: { gateKind: 'build' },
    };
    const failTest: GateResult = {
      gateName: 'verified-test',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 1,
      findings: [],
      evidence: { gateKind: 'test' },
    };
    const failOracle: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 1,
      findings: [],
      evidence: { gateKind: 'oracle' },
    };

    expect(areDeterministicGatesPassing([passBuild, failOracle])).toBe(true);
    expect(areDeterministicGatesPassing([passBuild, failTest, failOracle])).toBe(false);
    expect(areDeterministicGatesPassing([passBuild])).toBe(false);
  });
});

// ─── Pipeline Tests: Warm Verify + Cold Certification + Parallel Waves ──────

describe.concurrent('Stage 4 warm verification, cold certification, and parallel convergence waves', () => {

  it('runs Round 1 cold -> Round 2 warm -> mandatory cold-cache certification, and recovers if cold catches a stale-cache bug', async () => {
    const root = await makeTempDir('warm-and-cold-cert');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-warm-cert',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxConvergenceRounds: 6, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const stage4VerifyPasses: Array<{ warm: boolean; cacheInWritable: boolean; passed: boolean }> = [];
    let resolverCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        resolverCalls += 1;
        // Attempt 1 writes WARM_ONLY_FIX (passes warm cache, fails cold certification!).
        // Attempt 2 writes COLD_SAFE_FIX (passes both warm and cold!).
        const tag = resolverCalls === 1 ? 'WARM_ONLY_FIX' : 'COLD_SAFE_FIX';
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          `// ${tag}\npub fn run_u1() -> i32 { 42 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 42); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `applied ${tag}`,
            resolvedFindingIds: ['oracle-1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const cacheDir = req.env?.['CARGO_TARGET_DIR'];
        const warm = Boolean(cacheDir);
        const cacheInWritable = warm ? Boolean(req.writableRoots?.includes(cacheDir!)) : true;

        const passed = content.includes('COLD_SAFE_FIX') || (warm && content.includes('WARM_ONLY_FIX'));
        stage4VerifyPasses.push({ warm, cacheInWritable, passed });
        return {
          exitCode: passed ? 0 : 1,
          stdout: passed ? 'oracle ok\n' : '',
          stderr: passed ? '' : (warm ? 'oracle initial failure' : 'stale-cache bug caught on cold certification'),
          durationMs: 1,
          timedOut: false,
        };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-warm-cold-cert',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(resolverCalls).toBe(2);

    // Exact sequence:
    // 1. Round 1: cold -> fail
    // 2. Round 2: warm -> pass (with cacheDir in writableRoots!)
    // 3. Round 2 mandatory cold certification -> fail (caught stale-cache bug!)
    // 4. Round 3: warm -> pass
    // 5. Round 3 mandatory cold certification -> pass!
    expect(stage4VerifyPasses).toEqual([
      { warm: false, cacheInWritable: true, passed: false },
      { warm: true, cacheInWritable: true, passed: true },
      { warm: false, cacheInWritable: true, passed: false },
      { warm: true, cacheInWritable: true, passed: true },
      { warm: false, cacheInWritable: true, passed: true },
    ]);
  });

  it('falls back to serial single-resolver whenever deterministic build/lint/test gates fail, even with multi-family oracle failures', async () => {
    const root = await makeTempDir('parallel-wave-broken-build-fallback');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-broken-build-serial',
      source: { path: sourceDir, language: 'c' },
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
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let sawWavePrompt = false;
    let sawSerialFailureSummaryPointer = false;
    let serialResolverCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        serialResolverCalls += 1;
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          sawWavePrompt = true;
        }
        if (
          req.prompt.includes('failure-summary.md')
          && req.prompt.includes('failure-clusters.json')
          && req.prompt.includes('targeted repro')
        ) {
          sawSerialFailureSummaryPointer = true;
        }
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// BUILD_AND_ORACLE_FIXED\npub fn run_u1() -> i32 { 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 1); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'fixed build and oracle serially',
            resolvedFindingIds: ['build-1', 'oracle-1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
      const fixed = content.includes('BUILD_AND_ORACLE_FIXED');
      if (req.command === 'mock-build' && !fixed && content.includes('INITIAL_U1')) {
        return { exitCode: 1, stdout: '', stderr: 'error[E0425]: cannot find value `x`', durationMs: 1, timedOut: false };
      }
      if (req.command === 'verify-oracle' && !fixed) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: [
            '  [TCL FAIL] alpha1.test (errors=1/2): ! alpha-1.1 failed',
            '  [TCL FAIL] alpha2.test (errors=1/2): ! alpha-2.1 failed',
            '  [TCL FAIL] beta1.test (errors=1/2): ! beta-1.1 failed',
            '  [TCL FAIL] beta2.test (errors=1/2): ! beta-2.1 failed',
          ].join('\n'),
          durationMs: 1,
          timedOut: false,
        };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-broken-build-serial',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(sawWavePrompt).toBe(false);
    expect(sawSerialFailureSummaryPointer).toBe(true);
    expect(serialResolverCalls).toBe(1);
  });

  it('does not inflate Stage 4 parallel wave fanout with historical Stage 3 audit-debt when an operator oracle fails on a single test', async () => {
    const root = await makeTempDir('audit-debt-no-wave-inflation');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-no-debt-wave',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxAuditRounds: 1,
        maxConvergenceRounds: 4,
        stage4ParallelWidth: 3,
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let stage4WavePrompts = 0;
    let stage4SerialResolvers = 0;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        // Leave multiple open Stage 3 audit-debt findings across BOTH units
        if (req.unitId === 'u1' || req.unitId === 'u2') {
          const u = req.unitId;
          return {
            json: {
              status: 'completed',
              summary: `contested stage3 debt in ${u}`,
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: [`crates/${u}/src/impl_${u}.rs`], checkedSymbols: [`run_${u}`] },
              findings: [
                { id: `parity:${u}:debt-1`, severity: 'major', category: 'parity', message: `${u} edge 1`, filePath: `crates/${u}/src/impl_${u}.rs`, repairPaths: [`crates/${u}/src/impl_${u}.rs`] },
                { id: `parity:${u}:debt-2`, severity: 'major', category: 'parity', message: `${u} edge 2`, filePath: `crates/${u}/src/impl_${u}.rs`, repairPaths: [`crates/${u}/src/impl_${u}.rs`] },
                { id: `parity:${u}:debt-3`, severity: 'major', category: 'parity', message: `${u} edge 3`, filePath: `crates/${u}/src/impl_${u}.rs`, repairPaths: [`crates/${u}/src/impl_${u}.rs`] },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'stage4 cross-unit audit clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: units.map((u) => `crates/${u.id}/src/impl_${u.id}.rs`), checkedSymbols: [] },
            verdicts: units.flatMap(({ id }) => [1, 2, 3].map((i) => ({
              findingId: `audit-debt:${id}:parity:${id}:debt-${i}`,
              status: 'confirmed-fixed',
              evidence: `Verified edge ${i} in crates/${id}/src/impl_${id}.rs`,
            }))),
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        if (req.unitId) {
          // Stage 3 unit-gate resolver leaves contested debt open
          return {
            json: {
              status: 'completed',
              summary: 'stage3 partial',
              resolvedFindingIds: [],
              unresolvedFindingIds: [`parity:${req.unitId}:debt-1`, `parity:${req.unitId}:debt-2`, `parity:${req.unitId}:debt-3`],
              modifiedFiles: [],
            },
          };
        }
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          stage4WavePrompts += 1;
        } else {
          stage4SerialResolvers += 1;
        }
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// SINGLE_ORACLE_FIXED\npub fn run_u1() -> i32 { 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 1); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed single oracle failure',
            resolvedFindingIds: ['sort3'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        if (!u1.includes('SINGLE_ORACLE_FIXED')) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: '  [TCL FAIL] sort3.test (errors=1/1): ! sort3-1.1 wrong order',
            durationMs: 1,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-no-debt-wave',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    // 6 open Stage 3 audit-debt items across u1 & u2 must NOT fan out a parallel wave for 1 oracle failure!
    expect(stage4WavePrompts).toBe(0);
    expect(stage4SerialResolvers).toBe(1);
  });
});
