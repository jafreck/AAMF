import { describe, expect } from 'vitest';
import { execFile as execFileCallback } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { openReadOnly, detectSymbolCycles } from '@jafreck/lore';
import type { MigrationTask } from '../../src/agents/types.js';
import { loadConfig } from '../../src/config/loader.js';
import { NativeGitRun } from '../../src/core/native-git-run.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { RecordingAgentLauncher, ReplayingAgentLauncher } from '../../src/core/replay-backend.js';
import { fileExists } from '../../src/util/fs.js';
import {
  CompiledScriptedLauncher,
  IDIOMATIC_BOUNDS_TS,
  TS_SOURCES,
  gitExec,
  initTargetGitRepo,
  type InvocationTrace,
} from '../helpers/compiled-simulation-harness.js';
import { simulationTest as it } from '../helpers/simulation-scenario.js';

it.aroundEach(async (runTest, { scenario }) => scenario.run(runTest), 120_000);

const execFile = promisify(execFileCallback);

async function inspectVerifiedControlDir(fixture: { root: string; targetDir: string; configPath: string; projectName: string }): Promise<{ controlDir: string; verifiedRef: string }> {
  const paths = buildRuntimePaths(fixture.root, fixture.projectName);
  const config = await loadConfig(fixture.configPath);
  const native = (await NativeGitRun.inspect({
    targetRoot: fixture.targetDir,
    stateDir: paths.stateDir,
    projectName: config.projectName,
    ...config.target.git,
  }))!;
  return { controlDir: native.controlDir, verifiedRef: native.verifiedRef };
}

async function readOracleEventsFromLogs(oracleLogDir: string): Promise<Array<{ kind: string; unitId?: string | null; appCliExists?: boolean; hasIdiomaticBounds?: boolean }>> {
  const files = (await readdir(oracleLogDir)).filter(f => f.endsWith('.log')).sort();
  const events: Array<{ kind: string; unitId?: string | null; appCliExists?: boolean; hasIdiomaticBounds?: boolean }> = [];
  for (const file of files) {
    const content = await readFile(join(oracleLogDir, file), 'utf-8');
    for (const line of content.split(/\r?\n/)) {
      const idx = line.indexOf('ORACLE_EVENT:');
      if (idx >= 0) {
        events.push(JSON.parse(line.slice(idx + 'ORACLE_EVENT:'.length)));
      }
    }
  }
  return events;
}

function assertDagExecutionOrder(
  tasks: readonly MigrationTask[],
  traces: readonly InvocationTrace[],
): void {
  const firstStartByTask = new Map<string, number>();
  const migratorEndByTask = new Map<string, number>();
  const testWriterStartByTask = new Map<string, number>();

  for (const trace of traces) {
    if (trace.invocation.phase !== 4 || !trace.invocation.workItemId) continue;
    const taskId = trace.invocation.workItemId;
    if (trace.invocation.agent === 'test-writer') {
      const prevTwStart = testWriterStartByTask.get(taskId);
      if (prevTwStart === undefined || trace.startSeq < prevTwStart) {
        testWriterStartByTask.set(taskId, trace.startSeq);
      }
      continue;
    }
    if (trace.invocation.agent === 'code-migrator') {
      const prevStart = firstStartByTask.get(taskId);
      if (prevStart === undefined || trace.startSeq < prevStart) {
        firstStartByTask.set(taskId, trace.startSeq);
      }
      const prevEnd = migratorEndByTask.get(taskId);
      if (prevEnd === undefined || trace.endSeq > prevEnd) {
        migratorEndByTask.set(taskId, trace.endSeq);
      }
    }
  }

  for (const task of tasks) {
    const taskStart = firstStartByTask.get(task.id);
    expect(taskStart, `Task ${task.id} never executed in Phase 4`).toBeDefined();
    for (const depId of task.dependencies) {
      const depEnd = migratorEndByTask.get(depId);
      expect(depEnd, `Dependency ${depId} of ${task.id} never completed in Phase 4`).toBeDefined();
      expect(
        taskStart!,
        `DAG violation: task ${task.id} started (seq=${taskStart}) before dependency ${depId} finished (seq=${depEnd})`,
      ).toBeGreaterThan(depEnd!);
    }
    const twStart = testWriterStartByTask.get(task.id);
    const genEnd = migratorEndByTask.get(task.id);
    if (twStart !== undefined && genEnd !== undefined) {
      expect(twStart).toBeGreaterThan(genEnd);
    }
  }
}

describe.concurrent('compiled-target multi-unit deterministic simulation', () => {
  it(
    'runs preflight + Phases 0–8 with real compilation, tests, lint, oracle, and idiomatic refactor',
    { timeout: 120_000 },
    async ({ scenario }) => {
      const fixture = await scenario.createFixture({
        projectName: 'sim-sync-epoch',
        maxParallelAgents: 2,
        idiomaticRefactor: true,
        withOracle: true,
        withLint: true,
      });

      const launcher = new CompiledScriptedLauncher();
      const runtime = scenario.createRuntime({ createAgentLauncher: () => launcher });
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
      scenario.expectNoNetworkRequests();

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
      assertDagExecutionOrder(tasks, launcher.traces);

      // 5. Verify chunked multi-unit Phase 5 final-parity-checker (once per compilation unit + workspace)
      const phase5Checkers = launcher.invocations.filter(i => i.agent === 'final-parity-checker');
      expect(phase5Checkers.map(i => i.workItemId).sort()).toEqual(['app', 'core', 'workspace']);

      // 6. Verify differential oracle captured expected & verified actual identically
      const { controlDir, verifiedRef } = await inspectVerifiedControlDir(fixture);
      const oracleDir = join(paths.artifactsDir, 'oracle');
      const expectedOut = (await readFile(join(oracleDir, 'expected.txt'), 'utf-8')).trim();
      const actualOut = (await execFile(
        process.execPath,
        [join(controlDir, 'packages/app/dist/app/cli.js')],
        { cwd: controlDir, encoding: 'utf-8' },
      )).stdout.trim();
      expect(actualOut).toBe(expectedOut);
      expect(JSON.parse(actualOut)).toEqual([
        { bounded: 12, product: 12, productEven: true, productOdd: false, sum: 7 },
        { bounded: 20, product: 35, productEven: false, productOdd: true, sum: 12 },
      ]);

      // 7. Verify Phase 7 idiomatic refactor actually landed on the verified branch
      expect(await gitExec(fixture.targetDir, 'show', `${verifiedRef}:packages/core/src/core/bounds.ts`) + '\n').toBe(
        IDIOMATIC_BOUNDS_TS,
      );
      expect(await fileExists(join(controlDir, 'tests/e2e/workflow.test.mjs'))).toBe(true);
      expect(await fileExists(join(controlDir, 'docs/migration-guide.md'))).toBe(true);
    },
  );

  it('records a full compiled migration and replays it deterministically into a fresh workspace', async ({ scenario }) => {
    const recordFixture = await scenario.createFixture({
      projectName: 'sim-record-replay',
      maxParallelAgents: 2,
      idiomaticRefactor: true,
      withOracle: true,
      withLint: true,
    });

    const transcriptPath = join(recordFixture.root, 'recorded-transcript.jsonl');
    const recordPaths = buildRuntimePaths(recordFixture.root, recordFixture.projectName);
    const recordControlDir = join(recordPaths.stateDir, 'native-worktrees', 'control');
    const recorder = new RecordingAgentLauncher(new CompiledScriptedLauncher(), {
      transcriptPath,
      targetRoot: recordControlDir,
      artifactsRoot: recordPaths.root,
    });

    const recordRuntime = scenario.createRuntime({ createAgentLauncher: () => recorder });
    await recordRuntime.initialize({ configPath: recordFixture.configPath, logLevel: 'error', silentConsole: true });
    const recordedResult = await recordRuntime.run();
    expect(recordedResult.success).toBe(true);

    // Prepare a brand-new workspace copying only the source repo, scripts, and config.
    const replayRoot = await realpath(await mkdtemp(join(tmpdir(), 'aamf-sim-replay-')));
    scenario.trackRoot(replayRoot);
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

    const replayPaths = buildRuntimePaths(replayRoot, recordFixture.projectName);
    const replayControlDir = join(replayPaths.stateDir, 'native-worktrees', 'control');
    const replayer = new ReplayingAgentLauncher({
      transcriptPath,
      targetRoot: replayControlDir,
      artifactsRoot: replayPaths.root,
    });

    const replayRuntime = scenario.createRuntime({ createAgentLauncher: () => replayer });
    await replayRuntime.initialize({ configPath: replayConfigPath, logLevel: 'error', silentConsole: true });
    const replayedResult = await replayRuntime.run();

    expect(replayedResult.success).toBe(true);
    expect(replayedResult.phases.map(p => p.phase)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    scenario.expectNoNetworkRequests();
    expect(replayer.replayedCount).toBeGreaterThan(0);
    expect(() => replayer.assertAllConsumed()).not.toThrow();

    // Verify identical compiled, tested, and oracle-verified output between recorded and replayed workspaces.
    const recordCliOut = (await execFile(
      process.execPath,
      [join(recordControlDir, 'packages/app/dist/app/cli.js')],
      { cwd: recordControlDir, encoding: 'utf-8' },
    )).stdout.trim();
    const replayCliOut = (await execFile(
      process.execPath,
      [join(replayControlDir, 'packages/app/dist/app/cli.js')],
      { cwd: replayControlDir, encoding: 'utf-8' },
    )).stdout.trim();
    expect(replayCliOut).toBe(recordCliOut);
    expect(await readFile(join(replayControlDir, 'packages/core/src/core/bounds.ts'), 'utf-8')).toBe(
      IDIOMATIC_BOUNDS_TS,
    );
  }, 120_000);

  it(
    'integrates interface contracts, build profiles, non-code assets, unit/policy/post-refactor oracles, and concurrent epoch invariants in sync-epoch mode',
    async ({ scenario }) => {
      const buildProfiles = [
        { name: 'portable', defines: ['NO_SIMD', 'STRICT_MATH'], platform: 'posix', notes: 'Deterministic scalar path' },
      ];
      const nonCodeAssets = [
        { path: 'assets/golden-vectors.json', kind: 'corpus' as const, targetPath: 'tests/fixtures/golden-vectors.json' },
      ];

      const fixture = await scenario.createFixture({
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

      const runtime = scenario.createRuntime({ createAgentLauncher: () => launcher });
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
      scenario.expectNoNetworkRequests();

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
      const oracleEvents = await readOracleEventsFromLogs(join(paths.logsCommandsDir, 'oracle'));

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
    120_000,
  );

  it(
    'runs onTaskExhaustion: quarantine end-to-end with real Git rollback, transitive dependent skipping, partial status, and handoff report',
    async ({ scenario }) => {
      const fixture = await scenario.createFixture({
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

      await initTargetGitRepo(fixture.targetDir);

      let parityTaskId: string | undefined;

      const launcher = new CompiledScriptedLauncher({
        beforeComplete: async (invocation, context) => {
          const sourceFiles = (context.payload?.sourceFiles ?? []) as string[];
          if (
            invocation.phase === 4 &&
            invocation.agent === 'code-migrator' &&
            sourceFiles.some(sf => sf.replace(/\\/g, '/').endsWith('core/parity.py'))
          ) {
            parityTaskId = invocation.workItemId;
            const targetRoot = context.config.target.outputPath;
            // Write dirty candidate content in worker workspace before failing.
            await mkdir(join(targetRoot, 'packages/core/src/core'), { recursive: true });
            await writeFile(join(targetRoot, 'packages/core/src/core/parity.ts'), 'export const dirtyCorruptedAttempt = true;\n', 'utf-8');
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
              const targetRoot = context.config.target.outputPath;
              const e2ePath = join(targetRoot, suiteBrief.outputLocation);
              await mkdir(join(targetRoot, 'tests/e2e'), { recursive: true });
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

      const runtime = scenario.createRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });
      const result = await runtime.run();

      // 1. Critical safety invariant: partial completion MUST NEVER report completed / success: true.
      expect(result.status).toBe('partial');
      expect(result.success).toBe(false);
      expect(parityTaskId).toBeDefined();

      // 2. Failing task rolled back cleanly and operator + verified branch are clean.
      const { controlDir, verifiedRef } = await inspectVerifiedControlDir(fixture);
      expect(await gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
      expect(await fileExists(join(controlDir, 'packages/core/src/core/parity.ts'))).toBe(false);

      // 3. Root-cause task and all transitive dependents recorded in quarantinedTasks.
      const quarantined = result.quarantinedTasks ?? [];
      const rootQuarantined = quarantined.filter(q => q.reason === 'exhausted');
      const upstreamQuarantined = quarantined.filter(q => q.reason === 'upstream-quarantined');
      expect(rootQuarantined.map(q => q.taskId)).toEqual([parityTaskId]);
      expect(upstreamQuarantined.length).toBeGreaterThanOrEqual(2);
      for (const dep of upstreamQuarantined) {
        expect(dep.rootCauseTaskId).toBe(parityTaskId);
      }

      // 4. Independent task (`core/bounds.py`) still migrated, compiled, tested, and committed cleanly on verifiedRef.
      expect(await fileExists(join(controlDir, 'packages/core/src/core/bounds.ts'))).toBe(true);
      const gitLog = await gitExec(fixture.targetDir, 'log', '--oneline', verifiedRef);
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
    120_000,
  );

  it(
    'recovers and commits a sync-epoch on the final allowed convergence iteration with diagnostic task narrowing',
    async ({ scenario }) => {
      const fixture = await scenario.createFixture({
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

      await initTargetGitRepo(fixture.targetDir);

      let injectedTestBug = false;
      const launcher = new CompiledScriptedLauncher({
        customWrite: async (invocation, context) => {
          const targetFiles = (context.payload?.targetFiles ?? []) as string[];
          if (
            invocation.phase === 4 &&
            invocation.agent === 'test-writer' &&
            !injectedTestBug &&
            targetFiles.some(tf => tf.replace(/\\/g, '/').endsWith('core/bounds.ts'))
          ) {
            injectedTestBug = true;
            const targetRoot = context.config.target.outputPath;
            const safeId = (context.taskId ?? 'unit').replace(/[^a-zA-Z0-9_-]/g, '_');
            const testPath = join(targetRoot, 'tests', `${safeId}.test.mjs`);
            await mkdir(join(targetRoot, 'tests'), { recursive: true });
            await writeFile(
              testPath,
              [
                "import test from 'node:test';",
                "import assert from 'node:assert/strict';",
                "test('injected bounds test failure', () => { assert.equal(1, 2, 'packages/core/src/core/bounds.ts'); });",
                '',
              ].join('\n'),
              'utf-8',
            );
            return [testPath];
          }
          if (invocation.phase === 4 && invocation.agent === 'parity-failure-resolver') {
            const targetRoot = context.config.target.outputPath;
            const testsDir = join(targetRoot, 'tests');
            const files = (await readdir(testsDir)).filter(f => f.endsWith('.test.mjs'));
            const fixed: string[] = [];
            for (const f of files) {
              const p = join(testsDir, f);
              const src = await readFile(p, 'utf-8');
              if (src.includes('injected bounds test failure')) {
                await writeFile(p, "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fixed bounds test', () => { assert.equal(1, 1); });\n", 'utf-8');
                fixed.push(p);
              }
            }
            if (fixed.length > 0) return fixed;
          }
          return undefined;
        },
      });

      const runtime = scenario.createRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });
      const result = await runtime.run();

      expect(injectedTestBug).toBe(true);
      expect(result.success).toBe(true);
      expect(await gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');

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
    120_000,
  );

  it(
    'catches a post-Phase-7 semantic regression (compiles & passes tests, fails differential oracle) via post-refactor-oracle-verify',
    async ({ scenario }) => {
      const fixture = await scenario.createFixture({
        projectName: 'sim-post-phase7-oracle-catch',
        executionMode: 'per-task',
        maxParallelAgents: 1,
        maxRetriesPerTask: 1,
        git: true,
        idiomaticRefactor: true,
        withOracle: true,
        withLint: true,
      });

      await initTargetGitRepo(fixture.targetDir);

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
        customWrite: async (invocation, context) => {
          const cliTarget = join(context.config.target.outputPath, 'packages/app/src/app/cli.ts');
          if (invocation.phase === 7 && invocation.agent === 'idiomatic-refactorer') {
            // Compiles cleanly, passes lint, AND passes all unit & E2E tests (which JSON.parse),
            // but breaks exact differential oracle output!
            await writeFile(cliTarget, prettyPrintedCli, 'utf-8');
            return [cliTarget];
          }
          if (invocation.phase === 7 && invocation.agent === 'parity-failure-resolver') {
            // Restore oracle-compliant compact serialization during post-refactor oracle recovery.
            await writeFile(cliTarget, TS_SOURCES['packages/app/src/app/cli.ts']!, 'utf-8');
            return [cliTarget];
          }
          return undefined;
        },
      });

      const runtime = scenario.createRuntime({ createAgentLauncher: () => launcher });
      await runtime.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });
      const result = await runtime.run();

      expect(result.success).toBe(true);
      expect(await gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');

      // Prove post-refactor-oracle-verify caught the semantic regression AFTER Phase 7 refactor
      // and triggered parity-failure-resolver in Phase 7 to restore oracle compliance.
      const phase7Resolvers = launcher.traces.filter(
        t => t.invocation.phase === 7 && t.invocation.agent === 'parity-failure-resolver',
      );
      expect(phase7Resolvers).toHaveLength(1);
      expect(phase7Resolvers[0]!.invocation.workItemId).toBe('post-refactor-oracle-verify');
      const { controlDir } = await inspectVerifiedControlDir(fixture);
      expect(await readFile(join(controlDir, 'packages/app/src/app/cli.ts'), 'utf-8')).toBe(TS_SOURCES['packages/app/src/app/cli.ts']);
    },
    120_000,
  );
});
