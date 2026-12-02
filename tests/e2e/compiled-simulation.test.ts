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
  createCompiledSimulationFixture,
  type InvocationTrace,
} from '../helpers/compiled-simulation-harness.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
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
});
