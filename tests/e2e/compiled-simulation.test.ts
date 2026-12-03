import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openReadOnly, detectSymbolCycles } from '@jafreck/lore';
import type { MigrationTask } from '../../src/agents/types.js';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { RecordingAgentLauncher, ReplayingAgentLauncher } from '../../src/core/replay-backend.js';
import { fileExists } from '../../src/util/fs.js';
import {
  CompiledScriptedLauncher,
  IDIOMATIC_BOUNDS_TS,
  TS_SOURCES,
  createCompiledSimulationFixture,
  gitExec,
  initTargetGitRepo,
  type InvocationTrace,
} from '../helpers/compiled-simulation-harness.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporaryRoots.splice(0).map(root =>
      rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    ),
  );
});

function assertDagExecutionOrder(
  tasks: readonly MigrationTask[],
  traces: readonly InvocationTrace[],
  executionMode: 'per-task' | 'sync-epoch' = 'per-task',
): void {
  const firstStartByTask = new Map<string, number>();
  const lastEndByTask = new Map<string, number>();
  const testWriterStartByTask = new Map<string, number>();
  const testWriterEndByTask = new Map<string, number>();

  for (const trace of traces) {
    if (trace.invocation.phase !== 4 || !trace.invocation.workItemId) continue;
    const taskId = trace.invocation.workItemId;
    if (executionMode === 'sync-epoch' && trace.invocation.agent === 'test-writer') {
      const prevTwStart = testWriterStartByTask.get(taskId);
      if (prevTwStart === undefined || trace.startSeq < prevTwStart) {
        testWriterStartByTask.set(taskId, trace.startSeq);
      }
      const prevTwEnd = testWriterEndByTask.get(taskId);
      if (prevTwEnd === undefined || trace.endSeq > prevTwEnd) {
        testWriterEndByTask.set(taskId, trace.endSeq);
      }
      continue;
    }
    const prevStart = firstStartByTask.get(taskId);
    if (prevStart === undefined || trace.startSeq < prevStart) {
      firstStartByTask.set(taskId, trace.startSeq);
    }
    const prevEnd = lastEndByTask.get(taskId);
    if (prevEnd === undefined || trace.endSeq > prevEnd) {
      lastEndByTask.set(taskId, trace.endSeq);
    }
  }

  for (const task of tasks) {
    const taskStart = firstStartByTask.get(task.id);
    expect(taskStart, `Task ${task.id} never executed in Phase 4`).toBeDefined();
    for (const depId of task.dependencies) {
      const depEnd = lastEndByTask.get(depId);
      expect(depEnd, `Dependency ${depId} of ${task.id} never completed in Phase 4`).toBeDefined();
      expect(
        taskStart!,
        `DAG violation: task ${task.id} started (seq=${taskStart}) before dependency ${depId} finished (seq=${depEnd})`,
      ).toBeGreaterThan(depEnd!);
    }
    if (executionMode === 'sync-epoch') {
      const twStart = testWriterStartByTask.get(task.id);
      const genEnd = lastEndByTask.get(task.id);
      if (twStart !== undefined && genEnd !== undefined) {
        expect(twStart).toBeGreaterThan(genEnd);
      }
    }
  }
}

describe('compiled-target multi-unit deterministic simulation', () => {
  it.each(['per-task', 'sync-epoch'] as const)(
    'runs preflight + Phases 0–8 with real compilation, tests, lint, oracle, and idiomatic refactor in %s mode',
    async (executionMode) => {
      const fixture = await createCompiledSimulationFixture({
        projectName: `sim-${executionMode}`,
        executionMode,
        maxParallelAgents: 2,
        idiomaticRefactor: true,
        withOracle: true,
        withLint: true,
      });
      temporaryRoots.push(fixture.root);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        new Error('External network access is forbidden in compiled simulation'),
      );

      const launcher = new CompiledScriptedLauncher();
      const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });

      // 1. $0 deterministic preflight readiness check
      const preflight = await runtime.preflight();
      expect(preflight.ready).toBe(true);
      expect(preflight.errors).toEqual([]);
      expect(preflight.index?.ok).toBe(true);
      expect(preflight.index?.symbols).toBeGreaterThanOrEqual(6);
      expect(preflight.index?.callRefsResolved).toBeGreaterThan(0);
      expect(preflight.graph?.taskCount).toBeGreaterThanOrEqual(4);
      expect(preflight.graph?.dependencyEdgeCount).toBeGreaterThanOrEqual(3);
      expect(preflight.graph?.criticalPathDepth).toBeGreaterThanOrEqual(3);
      expect(preflight.graph?.maxParallelism).toBeGreaterThanOrEqual(1);
      expect(preflight.graph?.sccCount).toBe(0);
      expect(preflight.cost?.tokens.expected).toBeGreaterThan(0);

      // 2. Full Phases 0–8 migration
      const result = await runtime.run();
      expect(result.success).toBe(true);
      expect(result.phases.map(p => p.phase)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 3. Verify Phase 3 adjudication + multi-unit re-projection + context threading
      expect(launcher.invocations.some(i => i.agent === 'adjudicator')).toBe(true);
      const migratorTraces = launcher.traces.filter(t => t.invocation.agent === 'code-migrator' && t.invocation.phase === 4);
      expect(migratorTraces.length).toBeGreaterThanOrEqual(4);
      for (const trace of migratorTraces) {
        const targetFiles = (trace.context.payload?.targetFiles ?? []) as string[];
        expect(targetFiles.length).toBeGreaterThan(0);
        for (const tf of targetFiles) {
          const normalized = tf.replace(/\\/g, '/');
          expect(
            normalized.includes('/packages/core/src/') || normalized.includes('/packages/app/src/'),
            `Expected unit-scoped targetFile, got: ${tf}`,
          ).toBe(true);
        }
        expect(
          trace.context.inputFiles.some(f => f.replace(/\\/g, '/').endsWith('/strategy.md')),
          'Expected strategy.md to be threaded into code-migrator inputFiles',
        ).toBe(true);
      }

      // 4. Verify symbol-level mutual-recursion SCC contraction + DAG execution ordering invariant
      const paths = buildRuntimePaths(fixture.root, fixture.projectName);
      const kbDb = openReadOnly(paths.kbDbFile);
      try {
        const symbolCycles = detectSymbolCycles(kbDb);
        expect(symbolCycles.length).toBeGreaterThanOrEqual(1);
      } finally {
        kbDb.close();
      }
      const tasks = JSON.parse(
        await readFile(join(paths.artifactsPlanningDir, 'tasks-merged.json'), 'utf-8'),
      ) as MigrationTask[];
      const parityTask = tasks.find(t => t.sourceFiles.some(sf => sf.endsWith('core/parity.py')));
      expect(parityTask?.symbols?.map(symbol => symbol.name)).toEqual(
        expect.arrayContaining(['is_even', 'is_odd']),
      );
      expect(tasks.some(t => t.dependencies.length > 0)).toBe(true);
      assertDagExecutionOrder(tasks, launcher.traces, executionMode);

      // 5. Verify chunked multi-unit Phase 5 final-parity-checker (once per compilation unit)
      const phase5Checkers = launcher.invocations.filter(i => i.agent === 'final-parity-checker');
      expect(phase5Checkers.map(i => i.workItemId).sort()).toEqual(['app', 'core']);

      // 6. Verify differential oracle captured expected & verified actual identically
      const oracleDir = join(paths.artifactsDir, 'oracle');
      const expectedOut = (await readFile(join(oracleDir, 'expected.txt'), 'utf-8')).trim();
      const actualOut = (await readFile(join(oracleDir, 'actual.txt'), 'utf-8')).trim();
      expect(actualOut).toBe(expectedOut);
      expect(JSON.parse(actualOut)).toEqual([
        { bounded: 12, product: 12, productEven: true, productOdd: false, sum: 7 },
        { bounded: 20, product: 35, productEven: false, productOdd: true, sum: 12 },
      ]);

      // 7. Verify Phase 7 idiomatic refactor actually landed and still compiles + passes tests
      expect(await readFile(join(fixture.targetDir, 'packages/core/src/core/bounds.ts'), 'utf-8')).toBe(
        IDIOMATIC_BOUNDS_TS,
      );
      expect(await fileExists(join(fixture.targetDir, 'tests/e2e/workflow.test.mjs'))).toBe(true);
      expect(await fileExists(join(fixture.targetDir, 'docs/migration-guide.md'))).toBe(true);
    },
    60_000,
  );

  it('records a full compiled migration and replays it deterministically into a fresh workspace', async () => {
    const recordFixture = await createCompiledSimulationFixture({
      projectName: 'sim-record-replay',
      executionMode: 'per-task',
      maxParallelAgents: 2,
      idiomaticRefactor: true,
      withOracle: true,
      withLint: true,
    });
    temporaryRoots.push(recordFixture.root);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('External network access is forbidden in record/replay simulation'),
    );

    const transcriptPath = join(recordFixture.root, 'recorded-transcript.jsonl');
    const recordPaths = buildRuntimePaths(recordFixture.root, recordFixture.projectName);
    const recorder = new RecordingAgentLauncher(new CompiledScriptedLauncher(), {
      transcriptPath,
      targetRoot: recordFixture.targetDir,
      artifactsRoot: recordPaths.root,
    });

    const recordRuntime = new MigrationRuntime({ createAgentLauncher: () => recorder });
    await recordRuntime.initialize({ configPath: recordFixture.configPath, logLevel: 'error', silentConsole: true });
    const recordedResult = await recordRuntime.run();
    expect(recordedResult.success).toBe(true);

    // Prepare a brand-new workspace copying only the source repo, scripts, and config.
    const replayRoot = await realpath(await mkdtemp(join(tmpdir(), 'aamf-sim-replay-')));
    temporaryRoots.push(replayRoot);
    await cp(recordFixture.sourceDir, join(replayRoot, 'source'), { recursive: true });
    await cp(recordFixture.scriptsDir, join(replayRoot, 'scripts'), { recursive: true });

    const originalConfig = await readFile(recordFixture.configPath, 'utf-8');
    const replayConfigPath = join(replayRoot, 'migration.config.json');
    await writeFile(
      replayConfigPath,
      originalConfig.replaceAll(recordFixture.scriptsDir, join(replayRoot, 'scripts')),
      'utf-8',
    );
    await mkdir(join(replayRoot, 'target'), { recursive: true });

    const replayTargetDir = join(replayRoot, 'target');
    const replayPaths = buildRuntimePaths(replayRoot, recordFixture.projectName);
    const replayer = new ReplayingAgentLauncher({
      transcriptPath,
      targetRoot: replayTargetDir,
      artifactsRoot: replayPaths.root,
    });

    const replayRuntime = new MigrationRuntime({ createAgentLauncher: () => replayer });
    await replayRuntime.initialize({ configPath: replayConfigPath, logLevel: 'error', silentConsole: true });
    const replayedResult = await replayRuntime.run();

    expect(replayedResult.success).toBe(true);
    expect(replayedResult.phases.map(p => p.phase)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(replayer.replayedCount).toBeGreaterThan(0);
    expect(() => replayer.assertAllConsumed()).not.toThrow();

    // Verify identical compiled, tested, and oracle-verified output between recorded and replayed workspaces.
    const recordCliOut = execFileSync(
      process.execPath,
      [join(recordFixture.targetDir, 'packages/app/dist/app/cli.js')],
      { cwd: recordFixture.targetDir, encoding: 'utf-8' },
    ).trim();
    const replayCliOut = execFileSync(
      process.execPath,
      [join(replayTargetDir, 'packages/app/dist/app/cli.js')],
      { cwd: replayTargetDir, encoding: 'utf-8' },
    ).trim();
    expect(replayCliOut).toBe(recordCliOut);
    expect(await readFile(join(replayTargetDir, 'packages/core/src/core/bounds.ts'), 'utf-8')).toBe(
      IDIOMATIC_BOUNDS_TS,
    );
  }, 60_000);

  it(
    'integrates interface contracts, build profiles, non-code assets, unit/policy/post-refactor oracles, and concurrent epoch invariants in sync-epoch mode',
    async () => {
      const buildProfiles = [
        { name: 'portable', defines: ['NO_SIMD', 'STRICT_MATH'], platform: 'posix', notes: 'Deterministic scalar path' },
      ];
      const nonCodeAssets = [
        { path: 'assets/golden-vectors.json', kind: 'corpus' as const, targetPath: 'tests/fixtures/golden-vectors.json' },
      ];

      const fixture = await createCompiledSimulationFixture({
        projectName: 'sim-large-scale-features',
        executionMode: 'sync-epoch',
        maxParallelAgents: 2,
        idiomaticRefactor: true,
        withOracle: true,
        withLint: true,
        interfaceContracts: true,
        buildProfiles,
        nonCodeAssets,
        withCoreUnitOracle: true,
        withPolicyCommand: true,
        epochControl: {
          levelsPerSync: 1,
          testEveryNEpochs: 1,
          preferCompilationUnitClosure: false,
          maxConvergenceIterations: 2,
        },
      });
      temporaryRoots.push(fixture.root);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        new Error('External network access is forbidden in compiled simulation'),
      );

      // Barrier to prove sibling code-migrator tasks in epoch 0 genuinely overlap concurrently.
      let activeMigrators = 0;
      let maxObservedMigratorConcurrency = 0;
      let releaseFirstMigrator: (() => void) | undefined;
      const firstMigratorWaiting = new Promise<void>((resolve) => {
        releaseFirstMigrator = resolve;
      });
      let firstEpochMigratorCount = 0;

      const launcher = new CompiledScriptedLauncher({
        beforeComplete: async (invocation) => {
          if (invocation.agent === 'code-migrator' && invocation.phase === 4) {
            activeMigrators++;
            maxObservedMigratorConcurrency = Math.max(maxObservedMigratorConcurrency, activeMigrators);
            firstEpochMigratorCount++;
            if (firstEpochMigratorCount === 1) {
              // Wait briefly for a sibling code-migrator in the same epoch to start concurrently.
              await Promise.race([
                firstMigratorWaiting,
                new Promise<void>((resolve) => setTimeout(resolve, 150)),
              ]);
            } else if (firstEpochMigratorCount === 2) {
              releaseFirstMigrator?.();
            }
            activeMigrators--;
          }
        },
      });

      const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });

      // 1. Preflight validates nonCodeAssets, buildProfiles, policyCommand, and unitVerifyCommands.
      const preflight = await runtime.preflight();
      expect(preflight.ready).toBe(true);
      expect(preflight.errors).toEqual([]);
      expect(preflight.checks).toContainEqual(
        expect.objectContaining({ name: 'source.buildProfiles', status: 'ok' }),
      );
      expect(preflight.checks).toContainEqual(
        expect.objectContaining({ name: 'source.nonCodeAssets', status: 'ok' }),
      );
      expect(preflight.checks).toContainEqual(
        expect.objectContaining({ name: 'oracle.policyCommand', status: 'ok' }),
      );
      expect(preflight.checks).toContainEqual(
        expect.objectContaining({ name: 'oracle.unitVerifyCommands.core', status: 'ok' }),
      );

      // 2. Run full Phases 0–8 migration.
      const result = await runtime.run();
      expect(result.success).toBe(true);
      expect(result.phases.map(p => p.phase)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
      expect(fetchSpy).not.toHaveBeenCalled();

      // 3. Verify Phase 3.5 interface-contract-designer ran in topological unit order (core -> app)
      //    and persisted interface-contracts.{json,md}.
      const contractTraces = launcher.traces.filter(t => t.invocation.agent === 'interface-contract-designer');
      expect(
        contractTraces.map(t => (t.context.payload?.unit as { id?: string } | undefined)?.id),
      ).toEqual(['core', 'app']);
      expect(contractTraces[0]!.endSeq).toBeLessThan(contractTraces[1]!.startSeq);
      expect(contractTraces[1]!.context.payload?.upstreamContracts).toEqual(
        expect.arrayContaining([expect.objectContaining({ unitId: 'core' })]),
      );

      const paths = buildRuntimePaths(fixture.root, fixture.projectName);
      const contractsJsonPath = join(paths.artifactsPlanningDir, 'interface-contracts.json');
      const contractsMdPath = join(paths.artifactsPlanningDir, 'interface-contracts.md');
      expect(await fileExists(contractsJsonPath)).toBe(true);
      expect(await fileExists(contractsMdPath)).toBe(true);
      const contractsJson = JSON.parse(await readFile(contractsJsonPath, 'utf-8')) as Array<{ unitId: string }>;
      expect(contractsJson.map(c => c.unitId)).toEqual(['core', 'app']);

      // 4. Verify interface-contracts.md, buildProfiles, and nonCodeAssets are threaded into
      //    Phase 4 code-migrator and parity-verifier contexts.
      const phase4MigratorTraces = launcher.traces.filter(
        t => t.invocation.phase === 4 && t.invocation.agent === 'code-migrator',
      );
      const phase4ParityTraces = launcher.traces.filter(
        t => t.invocation.phase === 4 && t.invocation.agent === 'parity-verifier',
      );
      expect(phase4MigratorTraces.length).toBeGreaterThanOrEqual(4);
      expect(phase4ParityTraces.length).toBeGreaterThanOrEqual(4);
      for (const trace of [...phase4MigratorTraces, ...phase4ParityTraces]) {
        const unitId = (trace.context.payload?.taskScope as { compilationUnit?: string } | undefined)?.compilationUnit;
        const expectedSuffix = unitId ? `/contracts/${unitId}.md` : '/interface-contracts.md';
        expect(
          trace.context.inputFiles.some(f => f.replace(/\\/g, '/').endsWith(expectedSuffix)),
          `Expected ${expectedSuffix} in ${trace.invocation.agent} inputFiles`,
        ).toBe(true);
        expect(trace.context.buildProfiles).toEqual(buildProfiles);
        expect(trace.context.nonCodeAssets).toEqual(nonCodeAssets);
      }

      // 5. Verify sibling code-migrator tasks genuinely overlapped concurrently while
      //    test-writer NEVER overlapped with code-migrator and always ran after its task's generation.
      expect(maxObservedMigratorConcurrency).toBeGreaterThanOrEqual(2);
      const phase4TestWriterTraces = launcher.traces.filter(
        t => t.invocation.phase === 4 && t.invocation.agent === 'test-writer',
      );
      expect(phase4TestWriterTraces.length).toBeGreaterThanOrEqual(4);
      for (const tw of phase4TestWriterTraces) {
        for (const cm of phase4MigratorTraces) {
          const overlaps = tw.startSeq < cm.endSeq && cm.startSeq < tw.endSeq;
          expect(
            overlaps,
            `test-writer (${tw.invocation.workItemId}) must never overlap code-migrator (${cm.invocation.workItemId})`,
          ).toBe(false);
        }
        const sameTaskMigrator = phase4MigratorTraces.find(
          cm => cm.invocation.workItemId === tw.invocation.workItemId,
        );
        expect(sameTaskMigrator).toBeDefined();
        expect(tw.startSeq).toBeGreaterThan(sameTaskMigrator!.endSeq);
      }

      // 6. Verify oracle milestone, Phase 5 policy+verify, and post-Phase-7 oracle verify ordering.
      const oracleEvents = (await readFile(fixture.oracleLogPath, 'utf-8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { kind: string; unitId?: string | null; appCliExists?: boolean; hasIdiomaticBounds?: boolean });

      const coreUnitEvents = oracleEvents.filter(e => e.kind === 'unit-verify' && e.unitId === 'core');
      expect(coreUnitEvents).toHaveLength(1);
      expect(coreUnitEvents[0]!.appCliExists).toBe(false);

      const phase5Policy = oracleEvents.filter(e => e.kind === 'policy' && e.unitId === null && e.hasIdiomaticBounds === false);
      const postRefactorPolicy = oracleEvents.filter(e => e.kind === 'policy' && e.unitId === null && e.hasIdiomaticBounds === true);
      expect(phase5Policy.length).toBeGreaterThanOrEqual(1);
      expect(postRefactorPolicy.length).toBeGreaterThanOrEqual(1);

      const phase5Verify = oracleEvents.filter(e => e.kind === 'verify' && e.hasIdiomaticBounds === false);
      const postRefactorVerify = oracleEvents.filter(e => e.kind === 'verify' && e.hasIdiomaticBounds === true);
      expect(phase5Verify).toHaveLength(1);
      expect(postRefactorVerify).toHaveLength(1);
    },
    60_000,
  );

  it(
    'runs onTaskExhaustion: quarantine end-to-end with real Git rollback, transitive dependent skipping, partial status, and handoff report',
    async () => {
      const fixture = await createCompiledSimulationFixture({
        projectName: 'sim-quarantine-e2e',
        executionMode: 'per-task',
        maxParallelAgents: 1,
        maxRetriesPerTask: 1,
        git: true,
        idiomaticRefactor: false,
        withOracle: false,
        withLint: true,
        onTaskExhaustion: 'quarantine',
      });
      temporaryRoots.push(fixture.root);
      await initTargetGitRepo(fixture.targetDir);

      let parityTaskId: string | undefined;
      const parityTargetFile = join(fixture.targetDir, 'packages/core/src/core/parity.ts');

      const launcher = new CompiledScriptedLauncher({
        beforeComplete: async (invocation, context) => {
          const sourceFiles = (context.payload?.sourceFiles ?? []) as string[];
          if (
            invocation.phase === 4 &&
            invocation.agent === 'code-migrator' &&
            sourceFiles.some(sf => sf.replace(/\\/g, '/').endsWith('core/parity.py'))
          ) {
            parityTaskId = invocation.workItemId;
            // Write dirty candidate content before failing to verify Git rollback cleans it up.
            await mkdir(join(fixture.targetDir, 'packages/core/src/core'), { recursive: true });
            await writeFile(parityTargetFile, 'export const dirtyCorruptedAttempt = true;\n', 'utf-8');
          }
        },
        fail: (invocation, context) => {
          const sourceFiles = (context.payload?.sourceFiles ?? []) as string[];
          const isParityTask =
            (parityTaskId && invocation.workItemId === parityTaskId) ||
            sourceFiles.some(sf => sf.replace(/\\/g, '/').endsWith('core/parity.py'));
          if (
            invocation.phase === 4 &&
            isParityTask &&
            (invocation.agent === 'code-migrator' || invocation.agent === 'parity-failure-resolver')
          ) {
            return 'injected terminal failure on core/parity.py task';
          }
          return undefined;
        },
        customWrite: async (invocation, context) => {
          // In Phase 6, target E2E suite exercises the surviving independent `bounds` module.
          if (invocation.phase === 6 && invocation.agent === 'test-writer') {
            const suiteBrief = context.payload?.e2eSuiteBrief as { outputLocation?: string } | undefined;
            if (suiteBrief?.outputLocation) {
              const e2ePath = join(fixture.targetDir, suiteBrief.outputLocation);
              await mkdir(join(fixture.targetDir, 'tests/e2e'), { recursive: true });
              await writeFile(
                e2ePath,
                [
                  "import test from 'node:test';",
                  "import assert from 'node:assert/strict';",
                  "import { clamp } from '../../packages/core/dist/core/bounds.js';",
                  '',
                  "test('surviving independent bounds module works', () => {",
                  '  assert.equal(clamp(42, 0, 20), 20);',
                  '});',
                  '',
                ].join('\n'),
                'utf-8',
              );
              return [e2ePath];
            }
          }
          return undefined;
        },
      });

      const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });
      const result = await runtime.run();

      // 1. Critical safety invariant: partial completion MUST NEVER report completed / success: true.
      expect(result.status).toBe('partial');
      expect(result.success).toBe(false);
      expect(parityTaskId).toBeDefined();

      // 2. Failing task rolled back cleanly and Git working tree is completely clean.
      expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
      expect(await fileExists(parityTargetFile)).toBe(false);

      // 3. Root-cause task and all transitive dependents recorded in quarantinedTasks.
      const quarantined = result.quarantinedTasks ?? [];
      const rootQuarantined = quarantined.filter(q => q.reason === 'exhausted');
      const upstreamQuarantined = quarantined.filter(q => q.reason === 'upstream-quarantined');
      expect(rootQuarantined.map(q => q.taskId)).toEqual([parityTaskId]);
      expect(upstreamQuarantined.length).toBeGreaterThanOrEqual(2);
      for (const dep of upstreamQuarantined) {
        expect(dep.rootCauseTaskId).toBe(parityTaskId);
      }

      // 4. Independent task (`core/bounds.py`) still migrated, compiled, tested, and committed cleanly.
      const boundsTarget = join(fixture.targetDir, 'packages/core/src/core/bounds.ts');
      expect(await fileExists(boundsTarget)).toBe(true);
      const gitLog = gitExec(fixture.targetDir, 'log', '--oneline');
      expect(gitLog.split('\n').length).toBeGreaterThanOrEqual(3);

      // 5. Generated observability report (reports/observability/index.md) contains
      //    Quarantined Tasks / Human Handoff naming root cause + skipped deps.
      const paths = buildRuntimePaths(fixture.root, fixture.projectName);
      const reportPath = join(paths.reportsObservabilityDir, 'index.md');
      expect(await fileExists(reportPath)).toBe(true);
      const reportMd = await readFile(reportPath, 'utf-8');
      expect(reportMd).toContain('## Quarantined Tasks / Human Handoff');
      expect(reportMd).toContain(parityTaskId!);
      for (const dep of upstreamQuarantined) {
        expect(reportMd).toContain(dep.taskId);
      }
    },
    60_000,
  );

  it(
    'recovers and commits a sync-epoch on the final allowed convergence iteration with diagnostic task narrowing',
    async () => {
      const fixture = await createCompiledSimulationFixture({
        projectName: 'sim-final-iter-repair',
        executionMode: 'sync-epoch',
        maxParallelAgents: 2,
        maxRetriesPerTask: 1,
        git: true,
        idiomaticRefactor: false,
        withOracle: true,
        withLint: true,
        epochControl: {
          levelsPerSync: 1,
          testEveryNEpochs: 1,
          preferCompilationUnitClosure: false,
          maxConvergenceIterations: 1,
        },
      });
      temporaryRoots.push(fixture.root);
      await initTargetGitRepo(fixture.targetDir);

      let injectedCompileBug = false;
      const launcher = new CompiledScriptedLauncher({
        customWrite: async (invocation, context) => {
          const targetFiles = (context.payload?.targetFiles ?? []) as string[];
          if (
            invocation.phase === 4 &&
            invocation.agent === 'code-migrator' &&
            !injectedCompileBug &&
            targetFiles.some(tf => tf.replace(/\\/g, '/').endsWith('core/bounds.ts'))
          ) {
            injectedCompileBug = true;
            const boundsPath = join(fixture.targetDir, 'packages/core/src/core/bounds.ts');
            await mkdir(join(fixture.targetDir, 'packages/core/src/core'), { recursive: true });
            await writeFile(
              boundsPath,
              'export function clamp(value: number, low: number, high: number): number {\n  return "compile-error";\n}\n',
              'utf-8',
            );
            return [boundsPath];
          }
          return undefined;
        },
      });

      const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });
      const result = await runtime.run();

      expect(injectedCompileBug).toBe(true);
      expect(result.success).toBe(true);
      expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');

      // Diagnostic-driven narrowing must scope parity-failure-resolver strictly to bounds.ts
      // (and NOT drag in sibling parity.ts from the same epoch).
      const resolverTraces = launcher.traces.filter(
        t => t.invocation.phase === 4 && t.invocation.agent === 'parity-failure-resolver',
      );
      expect(resolverTraces).toHaveLength(1);
      const resolvedTargets = ((resolverTraces[0]!.context.payload?.targetFiles ?? []) as string[]).map(f =>
        f.replace(/\\/g, '/'),
      );
      expect(resolvedTargets.some(f => f.endsWith('core/bounds.ts'))).toBe(true);
      expect(resolvedTargets.some(f => f.endsWith('core/parity.ts'))).toBe(false);
    },
    60_000,
  );

  it(
    'catches a post-Phase-7 semantic regression (compiles & passes tests, fails differential oracle) via post-refactor-oracle-verify',
    async () => {
      const fixture = await createCompiledSimulationFixture({
        projectName: 'sim-post-phase7-oracle-catch',
        executionMode: 'per-task',
        maxParallelAgents: 1,
        maxRetriesPerTask: 1,
        git: true,
        idiomaticRefactor: true,
        withOracle: true,
        withLint: true,
      });
      temporaryRoots.push(fixture.root);
      await initTargetGitRepo(fixture.targetDir);

      const cliPath = join(fixture.targetDir, 'packages/app/src/app/cli.ts');
      const prettyPrintedCli = TS_SOURCES['packages/app/src/app/cli.ts']!.replace(
        '  return JSON.stringify(\n',
        '  return JSON.stringify(\n',
      ).replace(
        '    ),\n  );',
        '    ),\n    null,\n    2,\n  );',
      );
      expect(prettyPrintedCli).not.toBe(TS_SOURCES['packages/app/src/app/cli.ts']);

      const launcher = new CompiledScriptedLauncher({
        structuredOutput: (invocation, _context, _attempt, defaultOutput) => {
          if (invocation.agent === 'idiomatic-reviewer' && invocation.workItemId === 'app') {
            return {
              ...defaultOutput,
              issues: [
                {
                  file: 'packages/app/src/app/cli.ts',
                  location: 'runCli',
                  category: 'idiom',
                  issue: 'Compact JSON serialization',
                  suggestion: 'Format JSON output with indentation',
                  details: 'Simulates an idiomatic refactor that subtly breaks oracle output formatting.',
                },
              ],
            };
          }
          if (invocation.agent === 'idiomatic-planner') {
            return {
              ...defaultOutput,
              tasks: [
                {
                  id: 'idiom-cli-001',
                  name: 'Format CLI JSON output',
                  description: 'Pretty-print JSON in packages/app/src/app/cli.ts.',
                  files: ['packages/app/src/app/cli.ts'],
                  issues: [
                    {
                      file: 'packages/app/src/app/cli.ts',
                      location: 'runCli',
                      issue: 'Compact JSON serialization',
                      suggestion: 'Format JSON output with indentation',
                    },
                  ],
                  dependencies: [],
                },
              ],
            };
          }
          return defaultOutput;
        },
        customWrite: async (invocation) => {
          if (invocation.phase === 7 && invocation.agent === 'idiomatic-refactorer') {
            // Compiles cleanly, passes lint, AND passes all unit & E2E tests (which JSON.parse),
            // but breaks exact differential oracle output!
            await writeFile(cliPath, prettyPrintedCli, 'utf-8');
            return [cliPath];
          }
          if (invocation.phase === 7 && invocation.agent === 'parity-failure-resolver') {
            // Restore oracle-compliant compact serialization during post-refactor oracle recovery.
            await writeFile(cliPath, TS_SOURCES['packages/app/src/app/cli.ts']!, 'utf-8');
            return [cliPath];
          }
          return undefined;
        },
      });

      const runtime = new MigrationRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });
      const result = await runtime.run();

      expect(result.success).toBe(true);
      expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');

      // Prove post-refactor-oracle-verify caught the semantic regression AFTER Phase 7 refactor
      // and triggered parity-failure-resolver in Phase 7 to restore oracle compliance.
      const phase7Resolvers = launcher.traces.filter(
        t => t.invocation.phase === 7 && t.invocation.agent === 'parity-failure-resolver',
      );
      expect(phase7Resolvers).toHaveLength(1);
      expect(phase7Resolvers[0]!.invocation.workItemId).toBe('post-refactor-oracle-verify');
      expect(await readFile(cliPath, 'utf-8')).toBe(TS_SOURCES['packages/app/src/app/cli.ts']);
    },
    60_000,
  );
});
