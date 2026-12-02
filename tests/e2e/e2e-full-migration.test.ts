import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm, readdir, readFile } from 'node:fs/promises';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { deriveCompletedPhases } from '../../src/core/checkpoint.js';
import { fileExists } from '../../src/util/fs.js';
import { e2eRuntimePaths, keepE2eArtifacts, validateE2ePreflight } from '../helpers/e2e.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const fixtureDir = join(__dirname, '..', 'fixtures', 'tiny-python-project');
const configPath = join(fixtureDir, 'migration.config.json');
const aamfRoot = join(fixtureDir, '.aamf');
const runtimePaths = e2eRuntimePaths(fixtureDir, 'tiny-calc-migration');
const tmpRoot = join(fixtureDir, 'tmp');
const outputDir = join(tmpRoot, 'e2e-output');

/**
 * Full end-to-end migration test that runs all configured phases against the
 * tiny-python-project fixture, producing a complete TypeScript output.
 *
 * Gated behind the AAMF_E2E=1 environment variable because it requires:
 * - A working `copilot` CLI binary on PATH
 * - Network access for LLM API calls
 * - A valid Copilot subscription
 *
 * Run with:
 *   AAMF_E2E=1 npx vitest run tests/e2e/e2e-full-migration.test.ts
 */
const runE2E = process.env.AAMF_E2E === '1';

describe.skipIf(!runE2E)('E2E Full Migration', () => {
  let result: Awaited<ReturnType<MigrationRuntime['run']>>;

  beforeAll(async () => {
    // Clean up any previous run artefacts
    await rm(aamfRoot, { recursive: true, force: true });
    await rm(tmpRoot, { recursive: true, force: true });
    await validateE2ePreflight({ configPath, fixtureRoot: fixtureDir, expectedProjectName: 'tiny-calc-migration' });

    // Run the full migration (all phases, no phase filter)
    const runtime = new MigrationRuntime();
    await runtime.initialize({
      configPath,
      logLevel: 'info',
    });
    result = await runtime.run();
  }, 1_800_000); // 30-minute timeout for a full migration

  afterAll(async () => {
    if (keepE2eArtifacts) return;
    // Clean up artefacts created during the test (even after failures)
    await rm(aamfRoot, { recursive: true, force: true });
    await rm(tmpRoot, { recursive: true, force: true });
  });

  // ── Overall result ───────────────────────────────────────────────────────

  it('should complete successfully', () => {
    expect(result.success).toBe(true);
    expect(result.projectName).toBe('tiny-calc-migration');
  });

  it('should execute all configured phases from the fixture config', () => {
    const phaseIds = result.phases.map(phase => phase.phase).sort((left, right) => left - right);
    expect(phaseIds).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('should have non-zero total duration', () => {
    expect(result.totalDuration).toBeGreaterThan(0);
  });

  it('should report token usage', () => {
    expect(result.tokenUsage.total).toBeGreaterThan(0);
    expect(Object.keys(result.tokenUsage.byPhase).length).toBeGreaterThan(0);
    expect(Object.keys(result.tokenUsage.byAgent).length).toBeGreaterThan(0);
  });

  it('should have no failed or blocked tasks', () => {
    expect(result.failedTasks).toEqual([]);
    expect(result.blockedTasks).toEqual([]);
  });

  // ── Per-phase checks ────────────────────────────────────────────────────

  it('Phase 0 (KB Indexing) should succeed', () => {
    const phase = result.phases.find(p => p.phase === 0);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('KB Indexing');
  });

  it('Phase 1 (Task Graph Construction) should succeed', () => {
    const phase = result.phases.find(p => p.phase === 1);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('Task Graph Construction');
  });

  it('Phase 2 (Knowledge Base Construction) should succeed', () => {
    const phase = result.phases.find(p => p.phase === 2);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('Knowledge Base Construction');
  });

  it('Phase 3 (Migration Strategy) should succeed', () => {
    const phase = result.phases.find(p => p.phase === 3);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('Migration Strategy');
  });

  it('Phase 4 (Iterative Migration) should succeed', () => {
    const phase = result.phases.find(p => p.phase === 4);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('Iterative Migration');
  });

  it('Phase 5 (Final Parity Verification) should succeed', () => {
    const phase = result.phases.find(p => p.phase === 5);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('Final Parity Verification');
  });

  it('Phase 6 (E2E Testing & Documentation) should succeed', () => {
    const phase = result.phases.find(p => p.phase === 6);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('E2E Testing & Documentation');
  });

  it('Phase 7 (Idiomatic Refactor gate) should complete cleanly', () => {
    const phase = result.phases.find(p => p.phase === 7);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('Idiomatic Refactor');
  });

  it('Phase 8 (Completion) should succeed', () => {
    const phase = result.phases.find(p => p.phase === 8);
    expect(phase).toBeDefined();
    expect(phase!.success).toBe(true);
    expect(phase!.name).toBe('Completion');
  });

  // ── Progress & checkpoint artefacts ──────────────────────────────────────

  it('should create a checkpoint recording all phases complete', async () => {
    const checkpointPath = runtimePaths.checkpointFile;
    expect(await fileExists(checkpointPath)).toBe(true);

    const checkpoint = JSON.parse(await readFile(checkpointPath, 'utf-8'));
    expect(checkpoint.projectName).toBe('tiny-calc-migration');
    expect(deriveCompletedPhases(checkpoint.__flowCheckpoint)).toEqual(expect.arrayContaining([0, 1, 2, 3, 4, 5, 6, 7, 8]));
  });

  it('should create progress.md covering every phase', async () => {
    const progressMd = await readFile(runtimePaths.progressReportFile, 'utf-8');
    expect(progressMd).toContain('tiny-calc-migration');
    expect(progressMd).toContain('Iterative Migration');
    expect(progressMd).toContain('Completion');
  });

  it('should produce log files', async () => {
    const logsDir = runtimePaths.logsRuntimeDir;
    expect(await fileExists(logsDir)).toBe(true);
    const logs = await readdir(logsDir);
    expect(logs.length).toBeGreaterThan(0);
  });

  // ── Output artefacts & behavioral parity ─────────────────────────────────

  it('should produce TypeScript output files', async () => {
    expect(await fileExists(outputDir)).toBe(true);
    const outputFiles = (await readdir(outputDir, { recursive: true })) as string[];

    // At minimum, we expect .ts files corresponding to the source modules
    const tsFiles = outputFiles.filter(f => f.endsWith('.ts'));
    expect(tsFiles.length).toBeGreaterThan(0);
  });

  it('should execute migrated TypeScript entry point with exact stdout parity against python3 main.py', async () => {
    const pyRun = spawnSync('python3', ['main.py'], {
      cwd: fixtureDir,
      encoding: 'utf-8',
      timeout: 30_000,
    });
    expect(pyRun.status).toBe(0);
    expect(pyRun.stdout.trim().length).toBeGreaterThan(0);

    const outputFiles = (await readdir(outputDir, { recursive: true })) as string[];
    const entryCandidate = outputFiles
      .filter(f =>
        !f.includes('node_modules') &&
        !f.includes('.test.') &&
        !f.includes('.spec.') &&
        /(?:^|[\\/])main\.ts$/i.test(f),
      )
      .sort((a, b) => a.length - b.length)[0];
    expect(entryCandidate).toBeDefined();

    const tsRun = spawnSync('npx', ['tsx', entryCandidate!], {
      cwd: outputDir,
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(tsRun.status, `tsx ${entryCandidate} stderr:\n${tsRun.stderr}`).toBe(0);
    expect(tsRun.stdout.trim()).toBe(pyRun.stdout.trim());
  });

  it('should produce and pass the generated test suite', async () => {
    const outputFiles = (await readdir(outputDir, { recursive: true })) as string[];
    const testFiles = outputFiles.filter(
      f => !f.includes('node_modules') && (f.includes('.test.') || f.includes('.spec.')),
    );
    expect(testFiles.length).toBeGreaterThan(0);

    const pkgPath = join(outputDir, 'package.json');
    let hasPackageTestScript = false;
    if (await fileExists(pkgPath)) {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf-8')) as {
        scripts?: Record<string, string>;
      };
      hasPackageTestScript = typeof pkg.scripts?.test === 'string' && pkg.scripts.test.trim().length > 0;
    }

    const testRun = hasPackageTestScript
      ? spawnSync('npm', ['test'], { cwd: outputDir, encoding: 'utf-8', timeout: 120_000 })
      : spawnSync('npx', ['vitest', 'run'], { cwd: outputDir, encoding: 'utf-8', timeout: 120_000 });
    expect(
      testRun.status,
      `Generated test suite failed:\nSTDOUT:\n${testRun.stdout}\nSTDERR:\n${testRun.stderr}`,
    ).toBe(0);
  });
});
