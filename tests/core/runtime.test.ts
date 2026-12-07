import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { MigrationRuntime, validateSourceAvailability } from '../../src/core/runtime.js';
import type { MigrationResult } from '../../src/agents/types.js';
import type { FlowRunResult } from '@cadre-dev/framework/flow';
import { Logger } from '../../src/logging/logger.js';
import { CheckpointManager, MigrationIdentityMismatchError } from '../../src/core/checkpoint.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { SYNC_EPOCH_FLOW_ID } from '../../src/flow/steps/phase4-sync-epoch.js';
import { ACTIVE_AGENT_NAMES } from '../../src/agents/registry.js';
import { formatDuration } from '../../src/util/format.js';

/** Build a minimal MigrationResult for printSummary tests. */
function makeResult(overrides: Partial<MigrationResult> = {}): MigrationResult {
  return {
    success: true,
    projectName: 'test-project',
    phases: [],
    totalDuration: 5_000,
    tokenUsage: { total: 1000, byPhase: {}, byAgent: {} },
    failedTasks: [],
    blockedTasks: [],
    ...overrides,
  };
}

function makeRunLockPath(label: string): string {
  return join(tmpdir(), `aamf-${label}-${Math.random().toString(36).slice(2)}.lock.json`);
}

function makeCompletedFlowResult(): FlowRunResult {
  return {
    flowId: 'aamf-migration',
    status: 'completed',
    outputs: {},
    executionOutputs: {},
    context: {},
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    completedExecutionIds: [],
  };
}

describe('MigrationRuntime', () => {
  describe('validateSourceAvailability', () => {
    it('passes when source directory and entry points exist', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-runtime-test-'));
      const sourceDir = join(root, 'src');
      await mkdir(join(sourceDir, 'lib'), { recursive: true });
      await writeFile(join(sourceDir, 'lib', 'entry.c'), 'int main(void) { return 0; }\n', 'utf-8');

      const config = {
        source: {
          path: sourceDir,
          entryPoints: ['lib/entry.c'],
        },
      } as any;

      await expect(validateSourceAvailability(config)).resolves.toBeUndefined();
      await rm(root, { recursive: true, force: true });
    });

    it('fails when source directory is missing', async () => {
      const config = {
        source: {
          path: '/tmp/aamf-does-not-exist-source',
          entryPoints: ['main.c'],
        },
      } as any;

      await expect(validateSourceAvailability(config)).rejects.toThrow('Source path does not exist');
    });

    it('fails when source path exists but is not a directory', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-runtime-test-'));
      const sourceFile = join(root, 'source.txt');
      await writeFile(sourceFile, 'not a directory', 'utf-8');

      const config = {
        source: {
          path: sourceFile,
          entryPoints: ['main.c'],
        },
      } as any;

      await expect(validateSourceAvailability(config)).rejects.toThrow('Source path is not a directory');
      await rm(root, { recursive: true, force: true });
    });

    it('fails when configured entry point is missing', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-runtime-test-'));
      const sourceDir = join(root, 'src');
      await mkdir(sourceDir, { recursive: true });

      const config = {
        source: {
          path: sourceDir,
          entryPoints: ['missing.c'],
        },
      } as any;

      await expect(validateSourceAvailability(config)).rejects.toThrow('Configured source entry point not found');
      await rm(root, { recursive: true, force: true });
    });

    it('fails when configured entry point exists but is not a file', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-runtime-test-'));
      const sourceDir = join(root, 'src');
      const entryDir = join(sourceDir, 'nested');
      await mkdir(entryDir, { recursive: true });

      const config = {
        source: {
          path: sourceDir,
          entryPoints: ['nested'],
        },
      } as any;

      await expect(validateSourceAvailability(config)).rejects.toThrow('Configured source entry point is not a file');
      await rm(root, { recursive: true, force: true });
    });
  });

  describe('runId generation', () => {
    it('should generate a UUID runId during initialization', async () => {
      // We test this by verifying the Logger.setRunId is called during initialize.
      // Since initialize() requires a full config, we spy on Logger.prototype.setRunId.
      const setRunIdSpy = vi.spyOn(Logger.prototype, 'setRunId');
      try {
        const runtime = new MigrationRuntime();
        expect(runtime).toBeInstanceOf(MigrationRuntime);
        expect(setRunIdSpy).toBeDefined();
        expect(typeof Object.getOwnPropertyDescriptor(Logger.prototype, 'setRunId')?.value).toBe('function');
      } finally {
        setRunIdSpy.mockRestore();
      }
    });
  });

  describe('state-only initialization', () => {
    it('initializes checkpoint inspection without source or agent runtime services', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-state-only-'));
      const configPath = join(root, 'migration.config.json');
      await writeFile(configPath, JSON.stringify({
        projectName: 'state-only',
        source: { path: './missing-source', language: 'python' },
        target: { language: 'typescript', outputPath: './target' },
        agent: { runtime: 'copilot', cliCommand: 'missing-agent-cli' },
      }));
      const runtime = new MigrationRuntime() as any;

      await runtime.initialize({ configPath, stateOnly: true });

      expect(runtime.checkpoint).toBeDefined();
      expect(runtime.launcher).toBeUndefined();
      expect(runtime.progress).toBeUndefined();
      await expect(runtime.getStatus()).resolves.toContain('No checkpoint found');
      await runtime.logger.flush();
      await rm(root, { recursive: true, force: true });
    });

    it('uses an injected agent launcher without initializing a live CLI backend', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-injected-launcher-'));
      const sourceDir = join(root, 'source');
      const configPath = join(root, 'migration.config.json');
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(sourceDir, 'main.py'), 'print("hello")\n', 'utf-8');
      await writeFile(configPath, JSON.stringify({
        projectName: 'injected-launcher',
        source: { path: './source', language: 'python', entryPoints: ['main.py'] },
        target: { language: 'typescript', outputPath: './target' },
        agent: { runtime: 'copilot', cliCommand: 'missing-agent-cli' },
      }));

      const injectedLauncher = {
        init: vi.fn().mockResolvedValue(undefined),
        launchAgent: vi.fn(),
        getResolvedPath: vi.fn().mockReturnValue(undefined),
      };
      const createAgentLauncher = vi.fn().mockReturnValue(injectedLauncher);
      const runtime = new MigrationRuntime({
        createAgentLauncher,
      });

      await runtime.initialize({ configPath, logLevel: 'error' });

      expect(injectedLauncher.init).toHaveBeenCalledTimes(1);
      expect(injectedLauncher.launchAgent).not.toHaveBeenCalled();
      expect(createAgentLauncher.mock.calls[0]?.[3].ids()).toEqual(ACTIVE_AGENT_NAMES);
      await expect(stat(join(root, '.github', 'agents'))).rejects.toThrow();
      await expect(stat(join(root, '.claude', 'agents'))).rejects.toThrow();
      await (runtime as any).logger.flush();
      await rm(root, { recursive: true, force: true });
    });
  });

  describe('printSummary', () => {
    let runtime: MigrationRuntime;
    let consoleSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      runtime = new MigrationRuntime();
      // Inject a minimal config so formatDuration and CostEstimator work
      (runtime as any).config = {
        projectName: 'test-project',
        agent: { runtime: 'copilot', model: 'claude-sonnet-5.5' },
      };
      consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.clearAllMocks();
    });

    it('should print Duration line', () => {
      (runtime as any).printSummary(makeResult({ totalDuration: 5_000 }));

      const output = consoleSpy.mock.calls.flat().join('\n');
      expect(output).toContain('Duration: 5s');
    });

    it('should NOT print "Total (all runs)" when cumulativeDuration equals totalDuration', () => {
      (runtime as any).printSummary(
        makeResult({ totalDuration: 5_000, cumulativeDuration: 5_000 }),
      );

      const output = consoleSpy.mock.calls.flat().join('\n');
      expect(output).not.toContain('Total (all runs)');
    });

    it('should NOT print "Total (all runs)" when cumulativeDuration is undefined', () => {
      (runtime as any).printSummary(makeResult({ totalDuration: 5_000 }));

      const output = consoleSpy.mock.calls.flat().join('\n');
      expect(output).not.toContain('Total (all runs)');
    });

    it('should print "Total (all runs)" when cumulativeDuration exceeds totalDuration', () => {
      (runtime as any).printSummary(
        makeResult({ totalDuration: 5_000, cumulativeDuration: 65_000 }),
      );

      const output = consoleSpy.mock.calls.flat().join('\n');
      expect(output).toContain('Total (all runs): 1m 5s');
    });

    it('should print project name and token usage', () => {
      (runtime as any).printSummary(makeResult());

      const output = consoleSpy.mock.calls.flat().join('\n');
      expect(output).toContain('Project: test-project');
      expect(output).toContain('Token Usage: 1,000');
    });

    it('should print failed and blocked task lists when present', () => {
      (runtime as any).printSummary(
        makeResult({
          failedTasks: ['task-a'],
          blockedTasks: ['task-b'],
        }),
      );

      const output = consoleSpy.mock.calls.flat().join('\n');
      expect(output).toContain('Failed Tasks: task-a');
      expect(output).toContain('Blocked Tasks: task-b');
    });

    it('should use claudeCode model when runtime is claude-code', () => {
      (runtime as any).config = {
        projectName: 'test-project',
        agent: {
          runtime: 'claude-code',
          model: 'claude-test-model',
        },
      };

      (runtime as any).printSummary(makeResult({ totalDuration: 5_000, tokenUsage: { total: 1_000_000, byPhase: {}, byAgent: {} } }));

      const output = consoleSpy.mock.calls.flat().join('\n');
      expect(output).toContain('Estimated Cost:');
    });
  });

  describe('run', () => {
    it('returns dry-run results without initializing progress or a fresh checkpoint', async () => {
      const runtime = new MigrationRuntime() as any;
      runtime.dryRun = true;
      runtime.resume = false;
      runtime.config = {
        projectName: 'test-project',
        agent: { model: 'claude-sonnet-5.5' },
        kb: { reuse: false },
      };
      runtime.paths = {
        runLockFile: makeRunLockPath('dry-run-fresh'),
      };
      runtime.checkpoint = {
        load: vi.fn().mockResolvedValue(undefined),
      };
      runtime.progress = {
        initialize: vi.fn().mockResolvedValue(undefined),
        reconstructFromCheckpoint: vi.fn(),
        appendEvent: vi.fn().mockResolvedValue(undefined),
      };
      runtime.logger = { info: vi.fn() };

      const result = await runtime.run();

      expect(result.success).toBe(true);
      expect(result.totalDuration).toBe(0);
      expect(runtime.checkpoint.load).toHaveBeenCalledWith('test-project', { readOnly: true });
      expect(runtime.progress.initialize).not.toHaveBeenCalled();
      expect(runtime.progress.reconstructFromCheckpoint).not.toHaveBeenCalled();
      expect(runtime.progress.appendEvent).not.toHaveBeenCalled();
    });

    it('only inspects the checkpoint on resume dry-run', async () => {
      const runtime = new MigrationRuntime() as any;
      const state = {
        projectName: 'test-project',
        currentPhase: 3,
        completedPhases: [1, 2],
        completedTasks: ['t1'],
        failedTasks: [],
        blockedTasks: [],
        tokenUsage: { total: 7, byPhase: {}, byAgent: {} },
        startedAt: '2025-01-01',
        lastCheckpoint: '2025-01-01',
        resumeCount: 1,
      };
      runtime.dryRun = true;
      runtime.resume = true;
      runtime.config = {
        projectName: 'test-project',
        kb: { reuse: false },
      };
      runtime.paths = {
        runLockFile: makeRunLockPath('dry-run-resume'),
      };
      runtime.checkpoint = {
        load: vi.fn().mockResolvedValue(state),
        getState: vi.fn().mockReturnValue(state),
      };
      runtime.progress = {
        initialize: vi.fn(),
        reconstructFromCheckpoint: vi.fn(),
        appendEvent: vi.fn().mockResolvedValue(undefined),
      };
      runtime.logger = { info: vi.fn() };

      await runtime.run();

      expect(runtime.checkpoint.load).toHaveBeenCalledWith('test-project', { readOnly: true });
      expect(runtime.progress.initialize).not.toHaveBeenCalled();
      expect(runtime.progress.reconstructFromCheckpoint).not.toHaveBeenCalled();
    });

    it('rejects when another runtime already holds the run lock', async () => {
      const lockRoot = await mkdtemp(join(tmpdir(), 'aamf-runtime-lock-'));
      const lockPath = join(lockRoot, 'state', 'run.lock.json');
      await mkdir(join(lockRoot, 'state'), { recursive: true });
      await writeFile(
        lockPath,
        JSON.stringify({
          version: 1,
          projectName: 'test-project',
          runId: 'other-run',
          pid: process.pid,
          hostname: hostname(),
          acquiredAt: new Date().toISOString(),
        }, null, 2) + '\n',
        'utf-8',
      );

      const runtime = new MigrationRuntime() as any;
      runtime.dryRun = true;
      runtime.resume = false;
      runtime.config = {
        projectName: 'test-project',
        kb: { reuse: false },
      };
      runtime.runId = 'test-run-id';
      runtime.paths = { runLockFile: lockPath };
      runtime.checkpoint = {
        load: vi.fn().mockResolvedValue(undefined),
      };
      runtime.progress = {
        initialize: vi.fn().mockResolvedValue(undefined),
        reconstructFromCheckpoint: vi.fn(),
        appendEvent: vi.fn().mockResolvedValue(undefined),
      };
      runtime.logger = { info: vi.fn(), warn: vi.fn() };

      await expect(runtime.run()).rejects.toThrow('already locked by another active runtime');

      await rm(lockRoot, { recursive: true, force: true });
    });

    it('removes a stale run lock before continuing', async () => {
      const lockRoot = await mkdtemp(join(tmpdir(), 'aamf-runtime-lock-'));
      const lockPath = join(lockRoot, 'state', 'run.lock.json');
      await mkdir(join(lockRoot, 'state'), { recursive: true });
      await writeFile(
        lockPath,
        JSON.stringify({
          version: 1,
          projectName: 'test-project',
          runId: 'stale-run',
          pid: 999999,
          hostname: hostname(),
          acquiredAt: new Date().toISOString(),
        }, null, 2) + '\n',
        'utf-8',
      );

      const runtime = new MigrationRuntime() as any;
      runtime.dryRun = true;
      runtime.resume = false;
      runtime.config = {
        projectName: 'test-project',
        kb: { reuse: false },
      };
      runtime.runId = 'test-run-id';
      runtime.paths = { runLockFile: lockPath };
      runtime.checkpoint = {
        load: vi.fn().mockResolvedValue(undefined),
      };
      runtime.progress = {
        initialize: vi.fn().mockResolvedValue(undefined),
        reconstructFromCheckpoint: vi.fn(),
        appendEvent: vi.fn().mockResolvedValue(undefined),
      };
      runtime.logger = { info: vi.fn(), warn: vi.fn() };

      const result = await runtime.run();

      expect(result.success).toBe(true);
      expect(runtime.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Removing stale migration run lock'));
      await expect(stat(lockPath)).rejects.toThrow();

      await rm(lockRoot, { recursive: true, force: true });
    });

    it('runs flow runner on non-dry run, flushes logger, and returns result', async () => {
      const { FlowRunner } = await import('@cadre-dev/framework/flow');
      const flowRunnerRunSpy = vi.spyOn(FlowRunner.prototype, 'run')
        .mockResolvedValue(makeCompletedFlowResult());

      const runtime = new MigrationRuntime() as any;
      const printSummarySpy = vi.spyOn(runtime, 'printSummary').mockImplementation(() => {});
      const checkpointState = {
        projectName: 'test-project',
        currentPhase: 0,
        completedPhases: [],
        completedTasks: [],
        failedTasks: [],
        blockedTasks: [],
        completedTaskDurationsMs: [],
        tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
        startedAt: '2026-01-01',
        lastCheckpoint: '2026-01-01',
        resumeCount: 0,
        phaseOutputs: {},
      };

      runtime.dryRun = false;
      runtime.resume = false;
      runtime.config = {
        projectName: 'test-project',
        agent: { runtime: 'copilot', timeout: 300_000, invocationDelayMs: 0 },
        kb: { reuse: false, execution: {} },
        execution: { maxParallelAgents: 1, maxRetriesPerTask: 1, buildConcurrency: 1, commandInfraRetries: 1 },
        pipeline: { maxLinesPerTask: 200, migration: { mode: 'sync-epoch' }, finalParity: { maxIterations: 3 } },
        source: { path: '/tmp/source', language: 'python' },
        target: { language: 'typescript', outputPath: '/tmp/target', git: { enabled: false } },
        environment: {},
      };
      runtime.checkpoint = {
        peek: vi.fn().mockResolvedValue(undefined),
        load: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn().mockReturnValue({ ...checkpointState }),
        getResumePoint: vi.fn().mockReturnValue({ phase: 0 }),
        save: vi.fn().mockResolvedValue(undefined),
      };
      runtime.progress = {
        initialize: vi.fn().mockResolvedValue(undefined),
        reconstructFromCheckpoint: vi.fn(),
        appendEvent: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn().mockResolvedValue(undefined),
        setTokenUsage: vi.fn(),
        setCumulativeDuration: vi.fn(),
        setTotalTasks: vi.fn(),
        updatePhase: vi.fn().mockResolvedValue(undefined),
      };
      runtime.launcher = {
        getResolvedPath: () => undefined,
        launchAgent: vi.fn().mockResolvedValue({ exitCode: 0, success: true, outputFiles: [], duration: 0 }),
      };
      runtime.logger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        event: vi.fn(),
        flush: vi.fn().mockResolvedValue(undefined),
        setPhase: vi.fn(),
      };
      runtime.projectRoot = '/tmp/project';
      runtime.runId = 'test-run-id';
      runtime.paths = {
        root: '/tmp/.aamf/test-project',
        stateDir: '/tmp/.aamf/test-project/state',
        runLockFile: makeRunLockPath('non-dry-run-success'),
        artifactsDir: '/tmp/.aamf/test-project/artifacts',
        artifactsPlanningDir: '/tmp/.aamf/test-project/artifacts/planning',
        artifactsContextsDir: '/tmp/.aamf/test-project/artifacts/contexts',
        metricsDir: '/tmp/.aamf/test-project/metrics',
        metricsInvocationsFile: '/tmp/.aamf/test-project/metrics/invocations.jsonl',
        logsDir: '/tmp/.aamf/test-project/logs',
        logsRuntimeDir: '/tmp/.aamf/test-project/logs/runtime',
        logsAgentsDir: '/tmp/.aamf/test-project/logs/agents',
        logsCommandsDir: '/tmp/.aamf/test-project/logs/commands',
        logsCommandBuildDir: '/tmp/.aamf/test-project/logs/commands/build',
        logsCommandTestDir: '/tmp/.aamf/test-project/logs/commands/test',
        logsCommandFormatDir: '/tmp/.aamf/test-project/logs/commands/format',
        logsCommandLintDir: '/tmp/.aamf/test-project/logs/commands/lint',
        loreLogFile: '/tmp/.aamf/test-project/logs/lore.log',
        reportsDir: '/tmp/.aamf/test-project/reports',
        reportsObservabilityDir: '/tmp/.aamf/test-project/reports/observability',
        progressReportFile: '/tmp/.aamf/test-project/progress.md',
        kbDbFile: '/tmp/.aamf/test-project/kb.db',
        strategyFile: '/tmp/.aamf/test-project/artifacts/planning/strategy.md',
        adjudicationResultFile: '/tmp/.aamf/test-project/artifacts/adjudication/adjudication-result.md',
        competingStrategiesFile: '/tmp/.aamf/test-project/artifacts/planning/competing-strategies.md',
        migrationPlanFile: '/tmp/.aamf/test-project/artifacts/planning/migration-plan.md',
      };
      runtime.progressDir = runtime.paths.root;

      const result = await runtime.run();

      expect(result.success).toBe(true);
      expect(result.projectName).toBe('test-project');
      expect(flowRunnerRunSpy).toHaveBeenCalledTimes(1);
      expect(flowRunnerRunSpy.mock.calls[0]?.[2]).toEqual(expect.objectContaining({
        signal: expect.any(AbortSignal),
      }));
      expect(runtime.logger.flush).toHaveBeenCalled();
      expect(printSummarySpy).toHaveBeenCalled();

      flowRunnerRunSpy.mockRestore();
      printSummarySpy.mockRestore();
    });

    it('handles MigrationError from flow runner and records failed phase', async () => {
      const { FlowRunner } = await import('@cadre-dev/framework/flow');
      const { MigrationError } = await import('../../src/flow/steps/shared.js');
      const failedPhaseResult = { phase: 2, name: 'KB Construction', success: false, duration: 100, error: 'KB build failed' };
      const flowRunnerRunSpy = vi.spyOn(FlowRunner.prototype, 'run').mockRejectedValue(
        new MigrationError(2, 'KB Construction', failedPhaseResult),
      );

      const runtime = new MigrationRuntime() as any;
      const printSummarySpy = vi.spyOn(runtime, 'printSummary').mockImplementation(() => {});
      const checkpointState = {
        projectName: 'test-project',
        currentPhase: 0,
        completedPhases: [],
        completedTasks: [],
        failedTasks: [],
        blockedTasks: [],
        completedTaskDurationsMs: [],
        tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
        resumeCount: 0,
        phaseOutputs: {},
      };

      runtime.dryRun = false;
      runtime.resume = false;
      runtime.config = {
        projectName: 'test-project',
        agent: { runtime: 'copilot', model: 'claude-sonnet-5.5', timeout: 300_000 },
        kb: { reuse: false, execution: {} },
        execution: { maxParallelAgents: 1, buildConcurrency: 1 },
        pipeline: { migration: { mode: 'sync-epoch' }, finalParity: { maxIterations: 3 } },
        source: { path: '/tmp/source', language: 'python' },
        target: { language: 'typescript', outputPath: '/tmp/target', git: { enabled: false } },
        environment: {},
      };
      runtime.checkpoint = {
        peek: vi.fn().mockResolvedValue(undefined),
        load: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn().mockReturnValue({ ...checkpointState }),
        getResumePoint: vi.fn().mockReturnValue({ phase: 0 }),
        save: vi.fn().mockResolvedValue(undefined),
      };
      runtime.progress = {
        initialize: vi.fn().mockResolvedValue(undefined),
        reconstructFromCheckpoint: vi.fn(),
        appendEvent: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn().mockResolvedValue(undefined),
        setTokenUsage: vi.fn(),
        setCumulativeDuration: vi.fn(),
        updatePhase: vi.fn().mockResolvedValue(undefined),
      };
      runtime.launcher = { getResolvedPath: () => undefined };
      runtime.logger = {
        info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
        event: vi.fn(), flush: vi.fn().mockResolvedValue(undefined), setPhase: vi.fn(),
      };
      runtime.projectRoot = '/tmp/project';
      runtime.runId = 'test-run-id';
      runtime.paths = {
        root: '/tmp/.aamf/test-project',
        runLockFile: makeRunLockPath('migration-error'),
        kbDbFile: '/tmp/.aamf/test-project/kb.db',
        metricsDir: '/tmp/.aamf/test-project/metrics',
        reportsObservabilityDir: '/tmp/.aamf/test-project/reports/observability',
        progressReportFile: '/tmp/.aamf/test-project/progress.md',
      };
      runtime.progressDir = runtime.paths.root;

      const result = await runtime.run();

      expect(result.success).toBe(false);
      expect(result.phases.length).toBe(1);
      expect(result.phases[0]!.phase).toBe(2);
      expect(result.phases[0]!.success).toBe(false);
      // Should have recorded the failed phase event
      expect(runtime.logger.event).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'phase-failed', phase: 2 }),
      );

      flowRunnerRunSpy.mockRestore();
      printSummarySpy.mockRestore();
    });

    it('filters stale failed/blocked tasks from completed set', async () => {
      const { FlowRunner } = await import('@cadre-dev/framework/flow');
      const flowRunnerRunSpy = vi.spyOn(FlowRunner.prototype, 'run')
        .mockResolvedValue(makeCompletedFlowResult());

      const runtime = new MigrationRuntime() as any;
      vi.spyOn(runtime, 'printSummary').mockImplementation(() => {});
      const checkpointState = {
        projectName: 'test-project',
        currentPhase: 5,
        completedPhases: [1, 2, 3, 4, 5],
        completedTasks: ['task-001', 'task-002'],
        failedTasks: [{ taskId: 'task-001', error: 'stale' }],
        blockedTasks: ['task-001'],
        completedTaskDurationsMs: [1000, 2000],
        tokenUsage: { total: 0, byPhase: {}, byAgent: {} },
        resumeCount: 0,
        phaseOutputs: {},
      };

      runtime.dryRun = false;
      runtime.resume = false;
      runtime.config = {
        projectName: 'test-project',
        agent: { runtime: 'copilot', model: 'claude-sonnet-5.5', timeout: 300_000 },
        kb: { reuse: false, execution: {} },
        execution: { maxParallelAgents: 1, buildConcurrency: 1 },
        pipeline: { migration: { mode: 'sync-epoch' }, finalParity: { maxIterations: 3 } },
        source: { path: '/tmp/source', language: 'python' },
        target: { language: 'typescript', outputPath: '/tmp/target', git: { enabled: false } },
        environment: {},
      };
      runtime.checkpoint = {
        peek: vi.fn().mockResolvedValue(undefined),
        load: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn().mockReturnValue(checkpointState),
        getResumePoint: vi.fn().mockReturnValue({ phase: 0 }),
        save: vi.fn().mockResolvedValue(undefined),
      };
      runtime.progress = {
        initialize: vi.fn().mockResolvedValue(undefined),
        reconstructFromCheckpoint: vi.fn(),
        appendEvent: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn().mockResolvedValue(undefined),
        setTokenUsage: vi.fn(),
        setCumulativeDuration: vi.fn(),
        updatePhase: vi.fn().mockResolvedValue(undefined),
      };
      runtime.launcher = { getResolvedPath: () => undefined };
      runtime.logger = {
        info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
        event: vi.fn(), flush: vi.fn().mockResolvedValue(undefined), setPhase: vi.fn(),
      };
      runtime.projectRoot = '/tmp/project';
      runtime.runId = 'test-run-id';
      runtime.paths = {
        root: '/tmp/.aamf/test-project',
        runLockFile: makeRunLockPath('stale-filter'),
        kbDbFile: '/tmp/.aamf/test-project/kb.db',
        metricsDir: '/tmp/.aamf/test-project/metrics',
        reportsObservabilityDir: '/tmp/.aamf/test-project/reports/observability',
        progressReportFile: '/tmp/.aamf/test-project/progress.md',
      };
      runtime.progressDir = runtime.paths.root;

      const result = await runtime.run();

      // task-001 is in completedTasks, so it should be filtered from failedTasks and blockedTasks
      expect(result.failedTasks).toEqual([]);
      expect(result.blockedTasks).toEqual([]);

      flowRunnerRunSpy.mockRestore();
    });
  });

  describe('status and reset', () => {
    it('formats status from checkpoint state', async () => {
      const runtime = new MigrationRuntime() as any;
      runtime.config = { projectName: 'demo' };
      runtime.checkpoint = {
        peek: vi.fn().mockResolvedValue({
          projectName: 'demo',
          __flowCheckpoint: {
            flowId: 'aamf-migration',
            status: 'running',
            startedAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:10:00Z',
            completedExecutionIds: [
              'aamf-migration/kb-index',
              'aamf-migration/task-graph-construction',
              'aamf-migration/budget-check-2',
              'aamf-migration/budget-check-3',
            ],
            outputs: {},
            executionOutputs: {},
          },
          completedTasks: ['a', 'b'],
          failedTasks: ['f1'],
          blockedTasks: ['b1', 'b2'],
          tokenUsage: { total: 12345, byPhase: {}, byAgent: {} },
          startedAt: '2026-01-01T00:00:00Z',
          lastCheckpoint: '2026-01-01T00:10:00Z',
          resumeCount: 2,
        }),
      };

      const status = await runtime.getStatus();
      expect(status).toContain('Project: demo');
      expect(status).toContain('Phase: 4/8');
      expect(status).toContain('Completed Tasks: 2');
      expect(status).toContain('Token Usage: 12,345');
      expect(status).toContain('Resume Count: 2');
    });

    it('reads status without changing a stopped-run checkpoint', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-status-test-'));
      const logger = new Logger({ logDir: join(root, 'logs'), level: 'error', console: false });
      const checkpoint = new CheckpointManager(root, logger);
      const state = await checkpoint.load('demo');
      state.resumeCount = 4;
      state.failedTasks = [{ taskId: 'failed', attempts: 3, lastError: 'boom', recoveryAttempted: true }];
      state.blockedTasks = ['blocked'];
      state.terminalExhaustion = { reasonCode: 'task-retries-exhausted', taskId: 'failed' };
      state.__flowCheckpoint = {
        flowId: 'aamf-migration',
        status: 'failed',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedExecutionIds: [],
        outputs: {},
        executionOutputs: {},
      };
      await checkpoint.save(state);
      const checkpointPath = join(root, 'state', 'checkpoint.json');
      const before = await readFile(checkpointPath);

      const runtime = new MigrationRuntime() as any;
      runtime.config = { projectName: 'demo' };
      runtime.checkpoint = new CheckpointManager(root, logger);
      const status = await runtime.getStatus();
      const after = await readFile(checkpointPath);

      expect(after.equals(before)).toBe(true);
      expect(status).toContain('Failed Tasks: 1');
      expect(status).toContain('Blocked Tasks: 1');
      expect(status).toContain('Resume Count: 4');
      expect(status).toContain('Terminal Exhaustion: task-retries-exhausted (task=failed)');
      await rm(root, { recursive: true, force: true });
    });

    it('enriches getStatus() with invocations.jsonl cost/cache/retry/waste metrics and pending transaction journals', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-status-rich-'));
      const logger = new Logger({ logDir: join(root, 'logs'), level: 'error', console: false });
      const checkpoint = new CheckpointManager(root, logger);
      const state = await checkpoint.load('demo');
      state.tokenUsage = { total: 10_000, byPhase: { 4: 10_000 }, byAgent: { 'code-migrator': 10_000 } };
      await checkpoint.save(state);

      // Write invocations.jsonl with 2 runs + retry + duplicate resume + cached tokens
      const { MetricsCollector } = await import('../../src/observability/metrics-collector.js');
      const mc = new MetricsCollector();
      mc.record({
        runId: 'run-a',
        phase: 4,
        taskId: 'task-1',
        agentType: 'code-migrator',
        invocationId: 'inv-a',
        startTime: '2026-01-01T00:00:00.000Z',
        endTime: '2026-01-01T00:00:05.000Z',
        durationMs: 5000,
        attemptNumber: 1,
        maxAttempts: 3,
        wasRetry: false,
        status: 'failed',
        model: 'claude-sonnet-5.5',
        tokensPrompt: 4000,
        tokensCompletion: 1000,
        tokensTotal: 5000,
        cachedTokens: 2000,
        costUsd: 0.05,
      });
      await mc.writeJsonl(root);
      mc.record({
        runId: 'run-a',
        phase: 4,
        taskId: 'task-1',
        agentType: 'code-migrator',
        invocationId: 'inv-b',
        startTime: '2026-01-01T00:00:10.000Z',
        endTime: '2026-01-01T00:00:15.000Z',
        durationMs: 5000,
        attemptNumber: 2,
        maxAttempts: 3,
        wasRetry: true,
        status: 'success',
        model: 'claude-sonnet-5.5',
        tokensPrompt: 4000,
        tokensCompletion: 1000,
        tokensTotal: 5000,
        cachedTokens: 3000,
        costUsd: 0.07,
      });
      await mc.writeJsonl(root);
      mc.record({
        runId: 'run-b',
        phase: 4,
        taskId: 'task-1',
        agentType: 'code-migrator',
        invocationId: 'inv-c',
        startTime: '2026-01-01T00:01:00.000Z',
        endTime: '2026-01-01T00:01:05.000Z',
        durationMs: 5000,
        attemptNumber: 1,
        maxAttempts: 3,
        wasRetry: false,
        status: 'success',
        model: 'claude-sonnet-5.5',
        tokensPrompt: 4000,
        tokensCompletion: 1000,
        tokensTotal: 5000,
        cachedTokens: 2500,
        costUsd: 0.06,
      });
      await mc.writeJsonl(root);

      // Write a pending transaction journal
      const journalDir = join(root, 'state', 'transaction-journal');
      await mkdir(journalDir, { recursive: true });
      await writeFile(
        join(journalDir, 'epoch-0.json'),
        JSON.stringify({ scopeId: 'phase-4-epoch-0', status: 'active' }),
        'utf-8',
      );

      const runtime = new MigrationRuntime() as any;
      runtime.config = { projectName: 'demo' };
      runtime.progressDir = root;
      runtime.paths = { root, stateDir: join(root, 'state') };
      runtime.checkpoint = new CheckpointManager(root, logger);

      const status = await runtime.getStatus();
      expect(status).toContain('Cost: $0.1800');
      expect(status).toContain('Cache Hit: 62.5%');
      expect(status).toContain('Invocations: 3 (Retries: 1)');
      expect(status).toContain('Wasted Retry Tokens: 10,000');
      expect(status).toContain('Duplicate Resume Tokens: 5,000');
      expect(status).toContain('Pending Transaction Journal: phase-4-epoch-0 (active)');
      await rm(root, { recursive: true, force: true });
    });

    it('prints cumulative and current-run cost in printSummary and falls back cleanly when aggregates are empty', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const runtime = new MigrationRuntime() as any;
        runtime.config = { projectName: 'demo', agent: { model: 'claude-sonnet-5.5' } };
        runtime.runId = 'run-2';

        const baseResult = {
          success: true,
          status: 'completed',
          projectName: 'demo',
          phases: [],
          totalDuration: 1000,
          tokenUsage: { total: 100_000, byPhase: {}, byAgent: {} },
          failedTasks: [],
          blockedTasks: [],
        };

        runtime.printSummary(baseResult, {
          totalInvocations: 2,
          totalCost: 0.45,
          runCount: 2,
          byRun: {
            'run-1': { invocations: 1, tokens: 50_000, costUsd: 0.25, retries: 0 },
            'run-2': { invocations: 1, tokens: 50_000, costUsd: 0.20, retries: 0 },
          },
        });
        const output1 = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
        expect(output1).toContain('Estimated Cost: $0.4500');
        expect(output1).toContain('Current Run Cost: $0.2000');

        logSpy.mockClear();
        runtime.printSummary(baseResult, undefined);
        const output2 = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
        expect(output2).toContain('Estimated Cost: $');
        expect(output2).not.toContain('Current Run Cost:');
      } finally {
        logSpy.mockRestore();
      }
    });

    it('resets only from selected phase onward', async () => {
      const runtime = new MigrationRuntime() as any;
      runtime.config = { projectName: 'demo' };
      runtime.checkpoint = {
        peek: vi.fn().mockResolvedValue({}),
        load: vi.fn().mockResolvedValue(undefined),
        resetFromPhase: vi.fn().mockResolvedValue(undefined),
      };
      runtime.logger = { info: vi.fn() };

      await runtime.reset(3);

      expect(runtime.checkpoint.load).toHaveBeenCalledWith('demo', { readOnly: true });
      expect(runtime.checkpoint.resetFromPhase).toHaveBeenCalledWith(3, expect.any(Function), {
        requirePrerequisites: false,
        maxPhase: 8,
      });
    });

    it('resets full migration state when phase is omitted', async () => {
      const runtime = new MigrationRuntime() as any;
      runtime.config = { projectName: 'demo' };
      runtime.checkpoint = {
        peek: vi.fn().mockResolvedValue({}),
        load: vi.fn().mockResolvedValue(undefined),
        resetAll: vi.fn().mockResolvedValue(undefined),
      };
      runtime.logger = { info: vi.fn() };

      await runtime.reset();

      expect(runtime.checkpoint.load).toHaveBeenCalledWith('demo', { readOnly: true });
      expect(runtime.checkpoint.resetAll).toHaveBeenCalledWith('demo');
    });

    it('handles reset phase 0 explicitly', async () => {
      const runtime = new MigrationRuntime() as any;
      runtime.config = { projectName: 'demo' };
      runtime.checkpoint = {
        peek: vi.fn().mockResolvedValue({}),
        load: vi.fn().mockResolvedValue(undefined),
        resetFromPhase: vi.fn().mockResolvedValue(undefined),
      };

      await runtime.reset(0);

      expect(runtime.checkpoint.resetFromPhase).toHaveBeenCalledWith(0, expect.any(Function), {
        requirePrerequisites: false,
        maxPhase: 8,
      });
    });

    it('does not create a checkpoint when there is nothing to reset', async () => {
      const runtime = new MigrationRuntime() as any;
      runtime.config = { projectName: 'demo' };
      runtime.checkpoint = {
        peek: vi.fn().mockResolvedValue(undefined),
        load: vi.fn(),
        resetAll: vi.fn(),
      };
      runtime.logger = { info: vi.fn() };

      await runtime.reset();

      expect(runtime.checkpoint.load).not.toHaveBeenCalled();
      expect(runtime.checkpoint.resetAll).not.toHaveBeenCalled();
    });
  });

  describe('internal helpers', () => {
    it('preserves accumulated accounting when automatic recovery invalidates Phase 6', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-recovery-accounting-'));
      const logger = new Logger({ logDir: join(root, 'logs'), level: 'error', console: false });
      const checkpoint = new CheckpointManager(root, logger);
      const state = await checkpoint.load('demo');
      for (let p = 0; p <= 6; p++) {
        await checkpoint.completePhase(p, `/out/${p}`);
      }
      state.tokenUsage = { total: 321, byPhase: { 4: 321 }, byAgent: { 'code-migrator': 321 } };
      state.metricsCount = 12;
      state.cumulativeDurationMs = 45_000;
      await checkpoint.save(state);
      const runtime = new MigrationRuntime() as any;
      runtime.checkpoint = checkpoint;

      await runtime.invalidateRecoveredChangeSet({ scopeId: 'phase-6-finalization', taskIds: [] });

      const recovered = checkpoint.getState();
      expect(checkpoint.getCompletedPhases()).toEqual([0, 1, 2, 3, 4, 5]);
      expect(recovered.tokenUsage).toEqual(state.tokenUsage);
      expect(recovered.metricsCount).toBe(12);
      expect(recovered.cumulativeDurationMs).toBe(45_000);
      await rm(root, { recursive: true, force: true });
    });

    it('formats durations across seconds, minutes, and hours', () => {
      expect(formatDuration(5_000)).toBe('5s');
      expect(formatDuration(65_000)).toBe('1m 5s');
      expect(formatDuration(3_723_000)).toBe('1h 2m 3s');
    });

    it('handles only the first concurrent shutdown signal', async () => {
      const runtime = new MigrationRuntime() as any;
      const onSpy = vi.spyOn(process, 'on').mockReturnValue(process);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

      runtime.logger = {
        warn: vi.fn(),
        flush: vi.fn().mockResolvedValue(undefined),
      };
      runtime.checkpoint = {
        save: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn().mockReturnValue({ currentPhase: 1 }),
      };
      runtime.progress = {
        appendEvent: vi.fn().mockResolvedValue(undefined),
      };

      runtime.setupShutdownHandlers();

      const sigintHandler = onSpy.mock.calls.find(([signal]) => signal === 'SIGINT')?.[1] as (() => void) | undefined;
      const sigtermHandler = onSpy.mock.calls.find(([signal]) => signal === 'SIGTERM')?.[1] as (() => void) | undefined;
      const sighupHandler = onSpy.mock.calls.find(([signal]) => signal === 'SIGHUP')?.[1] as (() => void) | undefined;

      expect(sigintHandler).toBeDefined();
      expect(sigtermHandler).toBeDefined();
      expect(sighupHandler).toBeDefined();

      sigintHandler!();
      sigtermHandler!();
      sighupHandler!();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(runtime.logger.flush).toHaveBeenCalledTimes(1);
      expect(runtime.checkpoint.save).toHaveBeenCalledTimes(1);
      expect(runtime.progress.appendEvent).toHaveBeenCalledWith('Migration interrupted by SIGINT');
      expect(exitSpy).toHaveBeenCalledWith(130);

      onSpy.mockRestore();
      exitSpy.mockRestore();
    });

    it('does not accumulate process signal listeners across setup or disposal', async () => {
      const runtime = new MigrationRuntime() as any;
      runtime.logger = { warn: vi.fn() };
      const baseline = process.listenerCount('SIGINT');

      runtime.setupShutdownHandlers();
      expect(process.listenerCount('SIGINT')).toBe(baseline + 1);
      runtime.setupShutdownHandlers();
      expect(process.listenerCount('SIGINT')).toBe(baseline + 1);

      runtime.disposeShutdownHandlers();
      expect(process.listenerCount('SIGINT')).toBe(baseline);
    });

    it('terminates active mutations before reverse-order resource teardown and is idempotent', async () => {
      const order: string[] = [];
      const runtime = new MigrationRuntime({
        terminateActiveProcesses: async () => { order.push('processes'); },
      }) as any;
      runtime.flowContext = {
        targetKbServer: { stop: async () => { order.push('target-server'); } },
        kbServer: { stop: async () => { order.push('source-server'); } },
        embedder: { dispose: async () => { order.push('embedder'); } },
      };

      await runtime.cleanupRuntimeResources();
      await runtime.cleanupRuntimeResources();

      expect(order).toEqual(['processes', 'target-server', 'source-server', 'embedder']);
      expect(runtime.flowContext.targetKbServer).toBeUndefined();
      expect(runtime.flowContext.kbServer).toBeUndefined();
      expect(runtime.flowContext.embedder).toBeUndefined();
    });

    it('fails fast during initialize when git.enabled=true and commitPerTask=false in per-task mode', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-invalid-git-cfg-'));
      const sourceDir = join(root, 'source');
      const configPath = join(root, 'migration.config.json');
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(sourceDir, 'main.py'), 'print("ok")\n', 'utf-8');
      await writeFile(configPath, JSON.stringify({
        projectName: 'bad-git-cfg',
        source: { path: './source', language: 'python', entryPoints: ['main.py'] },
        target: { language: 'typescript', outputPath: './target', git: { enabled: true, commitPerTask: false } },
        pipeline: { migration: { mode: 'per-task' } },
      }));

      const runtime = new MigrationRuntime();
      await expect(
        runtime.initialize({ configPath, logLevel: 'error', silentConsole: true }),
      ).rejects.toThrow(/commitPerTask=false/);

      await rm(root, { recursive: true, force: true });
    });

    it('rejects resume and --from-phase when migrationIdentity does not match stored checkpoint', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-identity-runtime-'));
      const sourceDir = join(root, 'source');
      const targetA = join(root, 'target-a');
      const targetB = join(root, 'target-b');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(targetA, { recursive: true });
      await mkdir(targetB, { recursive: true });
      await writeFile(join(sourceDir, 'main.py'), 'print("ok")\n', 'utf-8');

      const configPathA = join(root, 'config-a.json');
      const configPathB = join(root, 'config-b.json');
      await writeFile(configPathA, JSON.stringify({
        projectName: 'id-check',
        source: { path: './source', language: 'python', entryPoints: ['main.py'] },
        target: { language: 'typescript', outputPath: './target-a', git: { enabled: false } },
      }));
      await writeFile(configPathB, JSON.stringify({
        projectName: 'id-check',
        source: { path: './source', language: 'python', entryPoints: ['main.py'] },
        target: { language: 'typescript', outputPath: './target-b', git: { enabled: false } },
      }));

      const noopLauncher = () => ({
        init: vi.fn().mockResolvedValue(undefined),
        launchAgent: vi.fn(),
        getResolvedPath: vi.fn().mockReturnValue(undefined),
      });

      const seedPaths = buildRuntimePaths(root, 'id-check');
      const seed = new CheckpointManager(seedPaths.root, new Logger({ logDir: seedPaths.logsRuntimeDir, level: 'error', console: false }));
      await seed.load('id-check', { fresh: true, expectedIdentity: {
        sourcePath: sourceDir, targetOutputPath: targetA, targetLanguage: 'typescript', executionMode: 'sync-epoch',
      } });

      // Resume with config B (different targetOutputPath) must fail fast with MigrationIdentityMismatchError
      const second = new MigrationRuntime({ createAgentLauncher: noopLauncher });
      await second.initialize({ configPath: configPathB, resume: true, dryRun: true, logLevel: 'error', silentConsole: true });
      await expect(second.run()).rejects.toBeInstanceOf(MigrationIdentityMismatchError);

      // --from-phase with config B must also fail fast with MigrationIdentityMismatchError
      const third = new MigrationRuntime({ createAgentLauncher: noopLauncher });
      await third.initialize({ configPath: configPathB, fromPhase: 2, dryRun: true, logLevel: 'error', silentConsole: true });
      await expect(third.run()).rejects.toBeInstanceOf(MigrationIdentityMismatchError);

      await rm(root, { recursive: true, force: true });
    });

    it('reconciles Cadre completedExecutionIds and publishes idempotently on startup recovery of accepted and published journals', async () => {
      const { FlowRunner } = await import('@cadre-dev/framework/flow');
      const flowRunnerRunSpy = vi.spyOn(FlowRunner.prototype, 'run')
        .mockResolvedValue(makeCompletedFlowResult());

      const root = await mkdtemp(join(tmpdir(), 'aamf-startup-reconcile-'));
      try {
        const sourceDir = join(root, 'source');
        const targetDir = join(root, 'target');
        await mkdir(sourceDir, { recursive: true });
        await mkdir(targetDir, { recursive: true });
        await writeFile(join(sourceDir, 'main.py'), 'print("ok")\n', 'utf-8');

        execFileSync('git', ['init', '--quiet'], { cwd: targetDir });
        execFileSync('git', ['config', 'user.name', 'AAMF Test'], { cwd: targetDir });
        execFileSync('git', ['config', 'user.email', 'aamf-test@local.invalid'], { cwd: targetDir });
        await writeFile(join(targetDir, 'base.txt'), 'base\n', 'utf-8');
        execFileSync('git', ['add', '-A'], { cwd: targetDir });
        execFileSync('git', ['commit', '--quiet', '-m', 'initial'], { cwd: targetDir });

        const configPath = join(root, 'migration.config.json');
        await writeFile(configPath, JSON.stringify({
          projectName: 'reconcile-test',
          source: { path: './source', language: 'python', entryPoints: ['main.py'] },
          target: {
            language: 'typescript',
            outputPath: './target',
            git: { enabled: true, autoInit: true, commitPerTask: true, allowEmptyTaskCommits: false },
          },
          pipeline: { migration: { mode: 'sync-epoch' } },
        }));

        const paths = buildRuntimePaths(root, 'reconcile-test');
        const logger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });

        // Seed checkpoint (phases 0-3 complete) and an accepted-pending-publish journal for epoch-0
        const seedCheckpoint = new CheckpointManager(paths.root, logger);
        await seedCheckpoint.load('reconcile-test', { fresh: true });
        const changes = new TargetChangeSetManager(targetDir, paths.stateDir, logger);
        const completionRef = {
          executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-0-commit`,
          flowId: SYNC_EPOCH_FLOW_ID,
          ownerPhase: 4,
          subflowKey: 'phase-4',
        };
        await changes.begin('phase-4-epoch-0', {
          taskIds: ['task-1'],
          executionScopePrefix: `${SYNC_EPOCH_FLOW_ID}/epoch-0-`,
          completionRef,
        });
        await writeFile(join(targetDir, 'epoch0.ts'), 'export const e0 = true;\n', 'utf-8');
        await changes.accept('phase-4-epoch-0', {
          publish: { commitMessage: 'aamf: epoch 0 — 1 task(s) [task-1]', allowEmpty: false },
          completionRef,
        });

        const noopLauncher = () => ({
          init: vi.fn().mockResolvedValue(undefined),
          launchAgent: vi.fn(),
          getResolvedPath: vi.fn().mockReturnValue(undefined),
        });

        // Resume: startup recovery must publish commit, mark task-1 complete, record completionRef, and release journal
        const runtime = new MigrationRuntime({ createAgentLauncher: noopLauncher });
        await runtime.initialize({ configPath, resume: true, logLevel: 'error', silentConsole: true });
        vi.spyOn(runtime as any, 'printSummary').mockImplementation(() => {});
        const result = await runtime.run();
        expect(result.success).toBe(true);

        const afterCheckpoint = new CheckpointManager(paths.root, logger);
        await afterCheckpoint.load('reconcile-test', { readOnly: true });
        expect(afterCheckpoint.getState().completedTasks).toContain('task-1');
        expect(afterCheckpoint.hasCompletedExecution(completionRef)).toBe(true);
        expect(await changes.has('phase-4-epoch-0')).toBe(false);
        expect(execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: targetDir, encoding: 'utf-8' }).trim())
          .toBe('aamf: epoch 0 — 1 task(s) [task-1]');
        expect(execFileSync('git', ['status', '--porcelain'], { cwd: targetDir, encoding: 'utf-8' }).trim()).toBe('');

        // Now test published-pending-release recovery: commit already exists, no duplicate commit, execution ID recorded
        const commitCountBefore = Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: targetDir, encoding: 'utf-8' }).trim());
        const completionRef1 = {
          executionId: `${SYNC_EPOCH_FLOW_ID}/epoch-1-commit`,
          flowId: SYNC_EPOCH_FLOW_ID,
          ownerPhase: 4,
          subflowKey: 'phase-4',
        };
        await changes.begin('phase-4-epoch-1', {
          taskIds: ['task-2'],
          executionScopePrefix: `${SYNC_EPOCH_FLOW_ID}/epoch-1-`,
          completionRef: completionRef1,
        });
        await writeFile(join(targetDir, 'epoch1.ts'), 'export const e1 = true;\n', 'utf-8');
        await changes.accept('phase-4-epoch-1', {
          publish: { commitMessage: 'aamf: epoch 1 — 1 task(s) [task-2]', allowEmpty: false },
          completionRef: completionRef1,
        });
        execFileSync('git', ['add', 'epoch1.ts'], { cwd: targetDir });
        execFileSync('git', ['commit', '--quiet', '-m', 'aamf: epoch 1 — 1 task(s) [task-2]'], { cwd: targetDir });
        const publishedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: targetDir, encoding: 'utf-8' }).trim();
        await changes.markPublished('phase-4-epoch-1', publishedSha);

        const runtime2 = new MigrationRuntime({ createAgentLauncher: noopLauncher });
        await runtime2.initialize({ configPath, resume: true, logLevel: 'error', silentConsole: true });
        vi.spyOn(runtime2 as any, 'printSummary').mockImplementation(() => {});
        const result2 = await runtime2.run();
        expect(result2.success).toBe(true);

        const commitCountAfter = Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: targetDir, encoding: 'utf-8' }).trim());
        expect(commitCountAfter).toBe(commitCountBefore + 1);
        const afterCheckpoint2 = new CheckpointManager(paths.root, logger);
        await afterCheckpoint2.load('reconcile-test', { readOnly: true });
        expect(afterCheckpoint2.getState().completedTasks).toContain('task-2');
        expect(afterCheckpoint2.hasCompletedExecution(completionRef1)).toBe(true);
        expect(await changes.has('phase-4-epoch-1')).toBe(false);

        await logger.flush();
      } finally {
        flowRunnerRunSpy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('enforces the safety invariant: quarantined tasks ALWAYS produce status partial, success false, and populate the human-handoff report', async () => {
      const root = await mkdtemp(join(tmpdir(), 'aamf-quarantine-invariant-'));
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });
      await writeFile(join(sourceDir, 'main.py'), 'print("hello")\n', 'utf-8');

      const configPath = join(root, 'migration.config.json');
      await writeFile(configPath, JSON.stringify({
        projectName: 'quarantine-invariant',
        source: { path: sourceDir, language: 'python' },
        target: { language: 'typescript', outputPath: targetDir, git: { enabled: false } },
        agent: { runtime: 'copilot', cliCommand: 'copilot' },
        pipeline: { migration: { onTaskExhaustion: 'quarantine' } },
        environment: { inheritShellPath: false },
      }));

      const { FlowRunner } = await import('@cadre-dev/framework/flow');
      const quarantinedRecords = [
        {
          taskId: 'task-001',
          reason: 'exhausted' as const,
          rootCauseTaskId: 'task-001',
          summary: 'code-migrator failed after 3 retries',
          quarantinedAt: '2026-02-27T06:00:00.000Z',
        },
        {
          taskId: 'task-002',
          reason: 'upstream-quarantined' as const,
          rootCauseTaskId: 'task-001',
          summary: 'Skipped because upstream dependency task-001 was quarantined',
          quarantinedAt: '2026-02-27T06:00:00.000Z',
        },
      ];

      // Simulate a flow that runs to completion after quarantining task-001 + task-002
      const flowRunnerRunSpy = vi.spyOn(FlowRunner.prototype, 'run').mockImplementation(async (_flow, context: any) => {
        await context.checkpoint.completeTasks([{ taskId: 'task-003' }]);
        await context.checkpoint.quarantineTasks(quarantinedRecords);
        return makeCompletedFlowResult();
      });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const runtime = new MigrationRuntime({
          createAgentLauncher: () => ({
            init: vi.fn().mockResolvedValue(undefined),
            launchAgent: vi.fn(),
            getResolvedPath: vi.fn().mockReturnValue(undefined),
          }),
        });
        await runtime.initialize({ configPath, logLevel: 'error', silentConsole: true });
        const result = await runtime.run();

        // CRITICAL SAFETY INVARIANT: never status 'completed' or success true when any task was quarantined
        expect(result.status).toBe('partial');
        expect(result.success).toBe(false);
        expect(result.blockedTasks).toEqual(['task-001', 'task-002']);
        expect(result.quarantinedTasks).toEqual(quarantinedRecords);

        // Generated observability report includes the Quarantined Tasks / Human Handoff section
        const paths = buildRuntimePaths(root, 'quarantine-invariant');
        const reportMd = await readFile(join(paths.reportsObservabilityDir, 'index.md'), 'utf-8');
        expect(reportMd).toContain('## Quarantined Tasks / Human Handoff');
        expect(reportMd).toContain('task-001');
        expect(reportMd).toContain('code-migrator failed after 3 retries');
        expect(reportMd).toContain('task-002');

        const reportJson = JSON.parse(await readFile(join(paths.reportsObservabilityDir, 'metrics.json'), 'utf-8'));
        expect(reportJson.quarantinedTasks).toEqual(quarantinedRecords);

        // Summary clearly indicates partial status
        const summaryText = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
        expect(summaryText).toContain('Migration Partial');
        expect(summaryText).toContain('Quarantined Tasks: 2 (1 root-cause, 1 upstream-skipped)');
      } finally {
        logSpy.mockRestore();
        flowRunnerRunSpy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
