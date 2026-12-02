import { describe, it, expect, afterEach } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { IndexHealthReport } from '@jafreck/lore';
import type { MigrationTask } from '../../src/agents/types.js';
import {
  computeCostForecast,
  computeDagMetrics,
  computeLineStats,
  extractExecutableToken,
  findExecutableOnPath,
  formatPreflightReport,
  isShellBuiltin,
  runPreflight,
  type PreflightReport,
} from '../../src/core/preflight.js';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { createMockConfig, makeTask } from '../helpers/mocks.js';

function task(id: string, overrides: Partial<MigrationTask> = {}): MigrationTask {
  return { ...makeTask(id, overrides.dependencies ?? []), ...overrides };
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function makeHealthReport(overrides: Partial<IndexHealthReport> = {}): IndexHealthReport {
  return {
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    ok: true,
    status: 'healthy',
    profile: 'migration-grade',
    databaseSchema: {} as IndexHealthReport['databaseSchema'],
    rootDir: '/src',
    branch: 'main',
    selection: {
      includeGlobs: ['**/*'],
      excludeGlobs: [],
      requiredGlobs: [],
      indexedFiles: 12,
      selectedFiles: 12,
    },
    coverage: {
      overall: {
        files: 12,
        filesWithSymbols: 12,
        symbolLessFiles: 0,
        symbols: 84,
        symbolCoverage: 1,
        filesWithCallRefs: 10,
        callFileCoverage: 0.83,
        calls: { total: 100, resolved: 92, external: 5, unresolved: 3, resolutionRate: 0.92 },
        filesWithTypeRefs: 8,
        typeFileCoverage: 0.67,
        types: { total: 50, resolved: 45, external: 3, unresolved: 2, resolutionRate: 0.9 },
        filesWithImports: 10,
        importFileCoverage: 0.83,
        imports: { total: 20, internalResolved: 18, externalResolved: 2, heuristic: 0, resolved: 20, unresolved: 0, resolutionRate: 1 },
      },
      byLanguage: {},
      byExtension: {},
    },
    symbolLessFiles: { total: 0, files: [], truncated: false },
    spans: { total: 84, invalid: 0, validRate: 1, byEntity: {}, samples: [], truncated: false },
    duplicates: {
      paths: { groups: 0, excessRows: 0, samples: [] },
      symbols: { groups: 0, excessRows: 0, samples: [] },
    },
    resolution: {
      methods: [],
      calls: { total: 100, resolved: 92, external: 5, unresolved: 3, resolutionRate: 0.92 },
      types: { total: 50, resolved: 45, external: 3, unresolved: 2, resolutionRate: 0.9 },
      relationships: { total: 0, resolved: 0, external: 0, unresolved: 0, resolutionRate: null },
    },
    unresolvedInternal: { total: 0, byEntity: {}, samples: [], truncated: false },
    provenance: {
      latestRun: null,
      latestBaselineRun: null,
      indexers: [],
      compilationDatabases: [],
      legacyScipMetadata: null,
      promotedGeneration: null,
      diagnostics: { compiler: [], positionConversions: [], supplementation: [] },
    },
    freshness: {
      source: 'baseline',
      baselineAgeSeconds: 0,
      latestIndexedAt: null,
      dirtyFiles: 0,
      overlayFiles: 0,
      overlaySymbols: 0,
      oldestDirtyAt: null,
      pendingGeneration: null,
      baselineHeadSha: null,
      overlayHeadSha: null,
    },
    warnings: [],
    errors: [],
    ...overrides,
  };
}

describe('shell executable extraction & PATH resolution', () => {
  it('extracts binary tokens from simple, env-prefixed, chained, and quoted commands', () => {
    expect(extractExecutableToken('')).toBeUndefined();
    expect(extractExecutableToken('cargo test --all')).toBe('cargo');
    expect(extractExecutableToken('RUST_LOG=debug cargo build')).toBe('cargo');
    expect(extractExecutableToken('env -u FOO BAR=1 pytest -q')).toBe('pytest');
    expect(extractExecutableToken('cd sub && npm run test')).toBe('npm');
    expect(extractExecutableToken('"/usr/local/bin/my tool" --flag')).toBe('/usr/local/bin/my tool');
    expect(extractExecutableToken('cd only-dir')).toBe('cd');
    expect(isShellBuiltin('echo')).toBe(true);
    expect(isShellBuiltin('cargo')).toBe(false);
  });

  it('resolves executables on PATH, explicit file paths, shell builtins, and missing binaries', async () => {
    const dir = await makeTempDir('aamf-preflight-bin-');
    const binDir = join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    const fakeTool = join(binDir, 'fake-tool');
    await writeFile(fakeTool, '#!/bin/sh\nexit 0\n', 'utf-8');
    await chmod(fakeTool, 0o755);

    const onPath = await findExecutableOnPath('fake-tool --version', `${binDir}${delimiter}/nonexistent`);
    expect(onPath).toEqual({ executable: 'fake-tool', resolvedPath: fakeTool });

    const byRelPath = await findExecutableOnPath('./bin/fake-tool --ok', '', dir);
    expect(byRelPath).toEqual({ executable: './bin/fake-tool', resolvedPath: fakeTool });

    const byAbsPath = await findExecutableOnPath(fakeTool, '');
    expect(byAbsPath).toEqual({ executable: fakeTool, resolvedPath: fakeTool });

    const builtin = await findExecutableOnPath('echo hello', '');
    expect(builtin).toEqual({ executable: 'echo', resolvedPath: 'shell-builtin', builtin: true });

    const missing = await findExecutableOnPath('definitely-not-installed-xyz', binDir);
    expect(missing).toEqual({ executable: 'definitely-not-installed-xyz' });

    const missingExplicit = await findExecutableOnPath('/no/such/binary-xyz', binDir);
    expect(missingExplicit).toEqual({ executable: '/no/such/binary-xyz' });

    const empty = await findExecutableOnPath('   ', binDir);
    expect(empty).toEqual({ executable: '' });
  });
});

describe('readiness metrics helpers', () => {
  it('computes total, median, p95, and max task lines', () => {
    expect(computeLineStats([])).toEqual({ total: 0, median: 0, p95: 0, max: 0 });

    const oddTasks: MigrationTask[] = [
      task('t1', { totalLines: 100 }),
      task('t2', { totalLines: 300 }),
      task('t3', { totalLines: 200 }),
    ];
    expect(computeLineStats(oddTasks)).toEqual({ total: 600, median: 200, p95: 300, max: 300 });

    const evenTasks: MigrationTask[] = [
      task('t1', { totalLines: 10 }),
      task('t2', { totalLines: 20 }),
      task('t3', { totalLines: 40 }),
      task('t4', { totalLines: undefined, lineRange: { start: 1, end: 100 } }),
    ];
    expect(computeLineStats(evenTasks)).toEqual({ total: 170, median: 30, p95: 100, max: 100 });
  });

  it('computes DAG critical-path depth and max parallelism across waves', () => {
    expect(computeDagMetrics([])).toEqual({
      taskCount: 0,
      dependencyEdgeCount: 0,
      criticalPathDepth: 0,
      maxParallelism: 0,
    });

    // Wave 0: a, b (width 2)
    // Wave 1: c (depends a), d (depends a, b), e (depends b) (width 3)
    // Wave 2: f (depends c, d, e) (width 1)
    // Wave 3: g (depends f) (width 1)
    const tasks: MigrationTask[] = [
      task('a', { dependencies: [] }),
      task('b', { dependencies: [] }),
      task('c', { dependencies: ['a'] }),
      task('d', { dependencies: ['a', 'b'] }),
      task('e', { dependencies: ['b'] }),
      task('f', { dependencies: ['c', 'd', 'e'] }),
      task('g', { dependencies: ['f'] }),
    ];

    expect(computeDagMetrics(tasks)).toEqual({
      taskCount: 7,
      dependencyEdgeCount: 8,
      criticalPathDepth: 4,
      maxParallelism: 3,
    });

    // Uncontracted cycles throw an explicit error; SCC preprocessing is explicit
    const cyclic: MigrationTask[] = [
      task('x', { dependencies: ['y'] }),
      task('y', { dependencies: ['x'] }),
    ];
    expect(() => computeDagMetrics(cyclic)).toThrow(/Circular dependency/);
    expect(computeDagMetrics(cyclic, [['x', 'y']])).toEqual({
      taskCount: 2,
      dependencyEdgeCount: 0,
      criticalPathDepth: 1,
      maxParallelism: 2,
    });
  });

  it('computes low / expected / high token and USD cost forecast', () => {
    const zero = computeCostForecast(0, 'claude-sonnet-5.5');
    expect(zero.tokens).toEqual({ low: 0, expected: 0, high: 0 });
    expect(zero.usd).toEqual({ low: 0, expected: 0, high: 0 });

    const forecast = computeCostForecast(10, 'claude-sonnet-5.5');
    expect(forecast.model).toBe('claude-sonnet-5.5');
    expect(forecast.tokens.low).toBeLessThan(forecast.tokens.expected);
    expect(forecast.tokens.expected).toBeLessThan(forecast.tokens.high);
    expect(forecast.usd.low).toBeLessThan(forecast.usd.expected);
    expect(forecast.usd.expected).toBeLessThan(forecast.usd.high);
    expect(forecast.usd.expected).toBeGreaterThan(0);
  });
});

describe('runPreflight', () => {
  it('returns ready=true, computes all Phase 0+1 metrics, and writes preflight-report.json', async () => {
    const projectRoot = await makeTempDir('aamf-preflight-ready-');
    const sourceDir = join(projectRoot, 'src');
    const binDir = join(projectRoot, 'bin');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(join(sourceDir, 'main.py'), 'def main():\n    return 1\n', 'utf-8');

    for (const tool of ['fake-copilot', 'fake-build', 'fake-test', 'fake-oracle']) {
      const p = join(binDir, tool);
      await writeFile(p, '#!/bin/sh\nexit 0\n', 'utf-8');
      await chmod(p, 0o755);
    }

    const config = createMockConfig({
      projectName: 'preflight-demo',
      source: { path: sourceDir, language: 'python', entryPoints: ['main.py'] },
      target: {
        language: 'typescript',
        outputPath: join(projectRoot, 'target'),
        buildCommand: 'fake-build',
        testCommand: 'fake-test',
      },
      oracle: {
        captureCommand: 'fake-oracle capture',
        verifyCommand: 'fake-oracle verify',
      },
      agentBackend: { runtime: 'copilot', cliCommand: 'fake-copilot', timeout: 300_000 },
      options: {
        maxLinesPerTask: 250,
        tokenBudget: 100_000, // intentionally below expected forecast to exercise warning
        git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
      },
    });

    const tasks: MigrationTask[] = [
      task('t1', { totalLines: 120, dependencies: [] }),
      task('t2', { totalLines: 300, dependencies: ['t1'] }), // exceeds maxLinesPerTask (250)
      task('t3', { totalLines: 180, dependencies: ['t1'] }),
    ];

    const report = await runPreflight({
      config,
      projectRoot,
      deps: {
        resolvePath: async () => binDir,
        runPhase0And1: async () => ({
          healthReport: makeHealthReport({
            warnings: [{ severity: 'warning', code: 'TEST_WARN', message: 'minor index note' }],
          }),
          taskGraph: {
            tasks,
            sccs: [['symA', 'symB']],
            compilationUnits: [],
          },
          dependencySummary: {
            fileCount: 12,
            totalLines: 600,
            modules: [],
            connectedComponents: [{ moduleIds: ['m1'], totalLines: 600 }],
            sccs: [['symA', 'symB']],
            fileMetrics: {},
          },
        }),
      },
    });

    expect(report.ready).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.index).toMatchObject({
      status: 'healthy',
      ok: true,
      files: 12,
      symbols: 84,
      callResolutionRate: 0.92,
      typeResolutionRate: 0.9,
    });
    expect(report.graph).toEqual({
      taskCount: 3,
      dependencyEdgeCount: 2,
      lines: { total: 600, median: 180, p95: 300, max: 300 },
      sccCount: 1,
      largestSccSize: 2,
      criticalPathDepth: 2,
      maxParallelism: 2,
      fileCount: 12,
      connectedComponentCount: 1,
      compilationUnitCount: 0,
    });
    expect(report.cost).toBeDefined();
    expect(report.warnings.some(w => w.includes('TEST_WARN'))).toBe(true);
    expect(report.warnings.some(w => w.includes('largest SCC: 2 task(s)'))).toBe(true);
    expect(report.warnings.some(w => w.includes('maxLinesPerTask'))).toBe(true);
    expect(report.warnings.some(w => w.includes('tokenBudget'))).toBe(true);
    expect(report.reportPath).toContain('preflight-report.json');

    const persisted = JSON.parse(await readFile(report.reportPath!, 'utf-8')) as PreflightReport;
    expect(persisted.projectName).toBe('preflight-demo');
    expect(persisted.ready).toBe(true);

    const formatted = formatPreflightReport(report);
    expect(formatted).toContain('READY');
    expect(formatted).toContain('92.0%');
    expect(formatted).toContain('Critical Path Depth:  2');
    expect(formatted).toContain('Max Parallelism:      2');
    expect(formatted).toContain('Cost & Token Forecast');
  });

  it('reports ready=false when agent CLI, toolchain commands, or source are missing', async () => {
    const projectRoot = await makeTempDir('aamf-preflight-missing-');
    const config = createMockConfig({
      projectName: 'preflight-broken',
      source: { path: join(projectRoot, 'does-not-exist'), language: 'python' },
      target: {
        language: 'rust',
        outputPath: join(projectRoot, 'target'),
        buildCommand: 'missing-cargo build',
        testCommand: 'missing-cargo test',
      },
      agentBackend: { runtime: 'claude-code', cliCommand: 'missing-claude-cli', timeout: 300_000 },
      options: {
        git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
      },
    });

    const report = await runPreflight({
      config,
      projectRoot,
      writeReport: false,
      deps: {
        resolvePath: async () => '',
      },
    });

    expect(report.ready).toBe(false);
    expect(report.reportPath).toBeUndefined();
    expect(report.checks.find(c => c.name === 'source')?.status).toBe('error');
    expect(report.checks.find(c => c.category === 'agent-cli')?.status).toBe('missing');
    expect(report.checks.find(c => c.name === 'target.buildCommand')?.status).toBe('missing');
    expect(report.checks.find(c => c.name === 'kb-index')?.status).toBe('skipped');
    expect(report.errors.length).toBeGreaterThanOrEqual(4);

    const formatted = formatPreflightReport(report);
    expect(formatted).toContain('NOT READY');
    expect(formatted).toContain('Errors:');
  });

  it('supports skipIndexing=true and handles Phase 0 / Phase 1 errors cleanly', async () => {
    const projectRoot = await makeTempDir('aamf-preflight-skip-');
    const sourceDir = join(projectRoot, 'src');
    await mkdir(sourceDir, { recursive: true });
    const config = createMockConfig({
      projectName: 'preflight-skip',
      source: { path: sourceDir, language: 'python' },
      target: { language: 'typescript', outputPath: join(projectRoot, 'target') },
      agentBackend: { runtime: 'copilot', cliCommand: 'echo', timeout: 300_000 },
      options: {
        git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
      },
    });

    const skipped = await runPreflight({
      config,
      projectRoot,
      skipIndexing: true,
      writeReport: false,
    });
    expect(skipped.ready).toBe(true);
    expect(skipped.indexingSkipped).toBe(true);
    expect(skipped.index).toBeUndefined();
    expect(skipped.graph).toBeUndefined();

    const failedIndex = await runPreflight({
      config,
      projectRoot,
      writeReport: false,
      deps: {
        runPhase0And1: async () => ({
          healthReport: makeHealthReport({
            ok: false,
            status: 'invalid',
            errors: [{ severity: 'error', code: 'NO_CALLS', message: '0 call refs' }],
          }),
          indexError: 'SCIP validation failed',
        }),
      },
    });
    expect(failedIndex.ready).toBe(false);
    expect(failedIndex.checks.find(c => c.name === 'kb-index')?.status).toBe('error');
    expect(failedIndex.errors).toContain('SCIP validation failed');

    const failedGraph = await runPreflight({
      config,
      projectRoot,
      writeReport: false,
      deps: {
        runPhase0And1: async () => ({
          healthReport: makeHealthReport({ ok: true, status: 'degraded' }),
          taskGraphError: 'task graph exploded',
        }),
      },
    });
    expect(failedGraph.ready).toBe(false);
    expect(failedGraph.checks.find(c => c.name === 'kb-index')?.status).toBe('warning');
    expect(failedGraph.checks.find(c => c.name === 'task-graph')?.status).toBe('error');
    expect(failedGraph.warnings.some(w => w.includes('degraded'))).toBe(true);
  });

  it('runs real Phase 0 + Phase 1 end-to-end via MigrationRuntime.preflight()', async () => {
    const projectRoot = await makeTempDir('aamf-preflight-e2e-');
    const sourceDir = join(projectRoot, 'source');
    const targetDir = join(projectRoot, 'target');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await writeFile(
      join(sourceDir, 'calc.py'),
      'def helper(x: int) -> int:\n    return x + 1\n\ndef compute(y: int) -> int:\n    return helper(y) * 2\n',
      'utf-8',
    );

    const configPath = join(projectRoot, 'migration.config.json');
    await writeFile(
      configPath,
      JSON.stringify({
        projectName: 'preflight-e2e',
        source: { path: sourceDir, language: 'python', entryPoints: ['calc.py'] },
        target: { language: 'typescript', outputPath: targetDir },
        agentBackend: { runtime: 'copilot', cliCommand: 'echo' },
        options: {
          git: { enabled: false },
        },
      }, null, 2),
      'utf-8',
    );

    const runtime = new MigrationRuntime();
    await runtime.initialize({
      configPath,
      stateOnly: true,
      logLevel: 'error',
      silentConsole: true,
    });

    const report = await runtime.preflight();
    expect(report.projectName).toBe('preflight-e2e');
    expect(report.checks.find(c => c.name === 'source')?.status).toBe('ok');
    expect(report.checks.find(c => c.category === 'agent-cli')?.status).toBe('ok');
    expect(report.reportPath).toContain('preflight-report.json');
    // Regardless of whether SCIP binary is installed in this environment,
    // kb-index check ran and produced structured output without hanging.
    const kbCheck = report.checks.find(c => c.name === 'kb-index');
    expect(kbCheck).toBeDefined();
    expect(['ok', 'warning', 'error']).toContain(kbCheck!.status);

    const formatted = formatPreflightReport({
      ...report,
      index: report.index ?? {
        status: 'healthy',
        ok: true,
        files: 1,
        symbols: 2,
        callRefsTotal: 0,
        callRefsResolved: 0,
        callResolutionRate: null,
        typeRefsTotal: 0,
        typeRefsResolved: 0,
        typeResolutionRate: null,
      },
    });
    expect(formatted).toContain('Migration Readiness Report');
    expect(formatted).toContain('n/a');
  }, 30_000);

  it('reports configured buildProfiles and validates declared nonCodeAssets paths', async () => {
    const projectRoot = await makeTempDir('aamf-preflight-assets-');
    const sourceDir = join(projectRoot, 'src');
    const corpusDir = join(sourceDir, 'tests', 'corpus');
    await mkdir(corpusDir, { recursive: true });
    await writeFile(join(corpusDir, 'sample.bin'), 'abc', 'utf-8');
    await writeFile(join(sourceDir, 'schema.json'), '{}', 'utf-8');

    const baseConfig = {
      projectName: 'preflight-assets',
      target: { language: 'rust', outputPath: join(projectRoot, 'target') },
      agentBackend: { runtime: 'copilot' as const, cliCommand: 'echo', timeout: 300_000 },
      options: {
        git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
      },
    };

    // Valid assets (both directory and file) + buildProfiles
    const okReport = await runPreflight({
      config: createMockConfig({
        ...baseConfig,
        source: {
          path: sourceDir,
          language: 'c',
          buildProfiles: [
            { name: 'avx2', defines: ['HAVE_AVX2=1'], platform: 'x86_64' },
            { name: 'scalar', defines: ['DISABLE_SIMD=1'] },
          ],
          nonCodeAssets: [
            { path: 'tests/corpus', kind: 'corpus' },
            { path: 'schema.json', kind: 'schema' },
          ],
        },
      }),
      projectRoot,
      skipIndexing: true,
      writeReport: false,
    });
    expect(okReport.ready).toBe(true);
    expect(okReport.checks.find(c => c.name === 'source.buildProfiles')).toMatchObject({
      category: 'source',
      status: 'ok',
      message: expect.stringContaining('2 build profile(s)'),
    });
    expect(okReport.checks.find(c => c.name === 'source.nonCodeAssets')).toMatchObject({
      category: 'source',
      status: 'ok',
      message: expect.stringContaining('2 declared non-code asset(s)'),
    });

    // Missing declared non-code asset -> error check and ready=false
    const missingReport = await runPreflight({
      config: createMockConfig({
        ...baseConfig,
        source: {
          path: sourceDir,
          language: 'c',
          nonCodeAssets: [
            { path: 'schema.json', kind: 'schema' },
            { path: 'tests/missing-corpus.bin', kind: 'corpus' },
          ],
        },
      }),
      projectRoot,
      skipIndexing: true,
      writeReport: false,
    });
    expect(missingReport.ready).toBe(false);
    expect(missingReport.checks.find(c => c.name === 'source.nonCodeAssets')).toMatchObject({
      category: 'source',
      status: 'error',
      message: expect.stringContaining('tests/missing-corpus.bin (corpus)'),
    });
    expect(missingReport.errors.some(e => e.includes('tests/missing-corpus.bin'))).toBe(true);

    // Unavailable source path -> nonCodeAssets check skipped
    const skippedAssetsReport = await runPreflight({
      config: createMockConfig({
        ...baseConfig,
        source: {
          path: join(projectRoot, 'nonexistent-source'),
          language: 'c',
          nonCodeAssets: [{ path: 'schema.json', kind: 'schema' }],
        },
      }),
      projectRoot,
      skipIndexing: true,
      writeReport: false,
    });
    expect(skippedAssetsReport.ready).toBe(false);
    expect(skippedAssetsReport.checks.find(c => c.name === 'source.nonCodeAssets')?.status).toBe('skipped');
  });

  it('checks oracle.policyCommand and oracle.unitVerifyCommands executables during preflight', async () => {
    const projectRoot = await makeTempDir('aamf-preflight-oracle-');
    const sourceDir = join(projectRoot, 'src');
    const binDir = join(projectRoot, 'bin');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    for (const tool of ['fake-cli', 'fake-policy', 'fake-xxhash']) {
      const p = join(binDir, tool);
      await writeFile(p, '#!/bin/sh\nexit 0\n', 'utf-8');
      await chmod(p, 0o755);
    }

    const config = createMockConfig({
      projectName: 'preflight-oracle',
      source: { path: sourceDir, language: 'c' },
      target: { language: 'rust', outputPath: join(projectRoot, 'target') },
      oracle: {
        policyCommand: 'fake-policy --check',
        unitVerifyCommands: {
          xxhash: 'fake-xxhash --test',
          fse: 'missing-fse-oracle --test',
        },
      },
      agentBackend: { runtime: 'copilot', cliCommand: 'fake-cli', timeout: 300_000 },
      options: {
        git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' },
      },
    });

    const report = await runPreflight({
      config,
      projectRoot,
      skipIndexing: true,
      writeReport: false,
      deps: { resolvePath: async () => binDir },
    });

    expect(report.ready).toBe(false);
    expect(report.checks.find(c => c.name === 'oracle.policyCommand')?.status).toBe('ok');
    expect(report.checks.find(c => c.name === 'oracle.unitVerifyCommands.xxhash')?.status).toBe('ok');
    expect(report.checks.find(c => c.name === 'oracle.unitVerifyCommands.fse')?.status).toBe('missing');
    expect(report.errors.some(e => e.includes('oracle.unitVerifyCommands.fse'))).toBe(true);
  });
});
