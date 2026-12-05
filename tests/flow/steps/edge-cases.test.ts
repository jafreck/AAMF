/**
 * Additional tests for uncovered lines in step files:
 * - final-parity.ts: failure paths (lines 38-42, 50-56)
 * - finalization.ts: suite retry logic, token budget check (lines 155-184)
 * - planning.ts: scaffold verification, adjudicator strategy variant detection (lines 89-95, 107, 121)
 * - idiomatic-refactor.ts: failure path, format/lint commands
 * - flow/index.ts: barrel import coverage
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeFile, mkdir } from 'node:fs/promises';

// ─── flow/index.ts barrel import ─────────────────────────────────────────────

// Static import to ensure v8 coverage tracks the barrel file
import * as flowModule from '../../../src/flow/index.js';

describe('flow/index.ts barrel exports', () => {
  it('should export migrationFlow', () => {
    expect(flowModule.migrationFlow).toBeDefined();
  });

  it('should export AamfFlowCheckpointAdapter', () => {
    expect(flowModule.AamfFlowCheckpointAdapter).toBeDefined();
  });

  it('should export TerminalExhaustionError', () => {
    expect(flowModule.TerminalExhaustionError).toBeDefined();
  });

  it('should export MigrationError', () => {
    expect(flowModule.MigrationError).toBeDefined();
  });

  it('should export classifyError', () => {
    expect(flowModule.classifyError).toBeDefined();
  });

  it('should export buildFlowUpToPhase', () => {
    expect(flowModule.buildFlowUpToPhase).toBeDefined();
  });

  it('should export nodeIdToPhase', () => {
    expect(flowModule.nodeIdToPhase).toBeDefined();
  });
});

// ─── Phase 5 failure paths ──────────────────────────────────────────────────

import { runFinalParityIteration } from '../../../src/flow/steps/final-parity.js';
import {
  setupFlowTest,
  setupFlowTestWithTasks,
  createMockLauncher,
  createFailingLauncher,
  makeAgentResult,
  writeE2eTestPlan,
} from '../../helpers/flow-mocks.js';
import type { FlowTestEnv } from '../../helpers/flow-mocks.js';

let env: FlowTestEnv;

afterEach(async () => {
  if (env) await env.cleanup();
});

describe('runFinalParityIteration — failure paths', () => {
  it('should throw MigrationError when final-parity-checker agent fails', async () => {
    const launcherFn = createFailingLauncher(['final-parity-checker']);
    env = await setupFlowTestWithTasks(launcherFn);

    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/Phase 5.*failed/);
  });

  it('should throw MigrationError when structured output has no valid fixes array', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        // Set fixes to a real array so the withParityPassOutput wrapper
        // leaves structuredOutput alone, but set outputParsed=false so
        // the step's condition `outputParsed && Array.isArray(...)` is false.
        return {
          extensions: { outputParsed: false, structuredOutput: { fixes: [{ description: 'dummy' }] } },
        };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/Phase 5.*failed/);
  });

  it('should throw MigrationError when outputParsed is false and fixes missing', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        // Wrapper would fill fixes: [], which makes it succeed.
        // To bypass, pass exitCode: 1, success: false to trigger the
        // early failure check at line 38-42
        return { exitCode: 1, success: false, error: 'checker crashed' };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/Phase 5.*failed/);
  });

  it('fails and checkpoints evidence when a required fix fails', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'final-parity-checker') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            fixes: [{ description: 'fix me', sourceFile: 'src/a.py', targetFile: 'src/a.ts' }],
          } },
        };
      }
      if (inv.agent === 'parity-failure-resolver') {
        return { exitCode: 1, success: false, error: 'fix failed' };
      }
      return {};
    });
    env = await setupFlowTestWithTasks(launcherFn);

    await expect(runFinalParityIteration(env.flowCtx)).rejects.toThrow(/Phase 5.*failed/);
    expect(await env.ctx.targetChanges.has('phase-5-fix-batch-0')).toBe(false);
  });
});

// ─── Phase 6 — Finalization: suite retry & budget ────────────────────────────

import { launchE2eSuiteWriters, launchE2eTestCrafter, launchDocWriter } from '../../../src/flow/steps/finalization.js';

describe('launchE2eSuiteWriters — budget and retry', () => {
  it('should fail required suites when token budget is exceeded', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      execution: { tokenBudget: 100 },
      target: { language: 'typescript', outputPath: env?.tempDir ?? '/tmp/target' },
    });

    // Record tokens past budget
    env.ctx.tokenTracker.record('code-migrator', 5, 200);

    await writeE2eTestPlan(env.ctx.paths.artifactsPlanningDir, [
      { id: 'suite-001', name: 'Auth E2E' },
    ]);

    await expect(launchE2eSuiteWriters(env.flowCtx)).rejects.toThrow(
      /Budget exceeded before required suite/,
    );

    // Suite writer should not have been invoked (budget exceeded)
    const testWriterInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'test-writer');
    expect(testWriterInvocations).toHaveLength(0);
  });

  it('should throw MigrationError when suite writer fails', async () => {
    const launcherFn = createFailingLauncher(['test-writer']);
    env = await setupFlowTest(launcherFn, {
      target: { language: 'typescript', outputPath: env?.tempDir ?? '/tmp/target' },
    });

    await writeE2eTestPlan(env.ctx.paths.artifactsPlanningDir, [
      { id: 'suite-001', name: 'Auth E2E' },
    ]);

    await expect(launchE2eSuiteWriters(env.flowCtx)).rejects.toThrow(/Phase 6.*failed/);
  });

  it('should fail required Phase 6 work when the plan contains no suites', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      target: { language: 'typescript', outputPath: env?.tempDir ?? '/tmp/target' },
    });

    await mkdir(env.ctx.paths.artifactsPlanningDir, { recursive: true });
    await writeFile(join(env.ctx.paths.artifactsPlanningDir, 'e2e-test-plan.json'), '[]');

    await expect(launchE2eSuiteWriters(env.flowCtx)).rejects.toThrow(/Phase 6.*failed/);
  });

  it('should skip completed suites when all are complete', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      target: { language: 'typescript', outputPath: env?.tempDir ?? '/tmp/target' },
    });

    await writeE2eTestPlan(env.ctx.paths.artifactsPlanningDir, [
      { id: 'suite-001', name: 'Auth E2E' },
    ]);

    // Mark suite batch completed in native Phase 6 subflow checkpoint
    const state = env.checkpoint.getState();
    state.subflowCheckpoints = {
      'phase-6-e2e': {
        ownerPhase: 6,
        snapshot: {
          flowId: 'phase-6-e2e-suites',
          status: 'running',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedExecutionIds: ['phase-6-e2e-suites/suite-batch-suite-001'],
          outputs: {},
          executionOutputs: {},
        },
      },
    };
    await env.checkpoint.save(state);

    await launchE2eSuiteWriters(env.flowCtx);
    expect(env.mockLauncher.invocations.filter(i => i.agent === 'test-writer')).toHaveLength(0);
  });
});

describe('launchE2eTestCrafter — failure path', () => {
  it('should throw MigrationError when e2e-test-crafter fails', async () => {
    const launcherFn = createFailingLauncher(['e2e-test-crafter']);
    env = await setupFlowTest(launcherFn);

    await expect(launchE2eTestCrafter(env.flowCtx)).rejects.toThrow(/Phase 6.*failed/);
  });
});

describe('launchDocWriter — failure path', () => {
  it('should throw MigrationError when documentation-writer fails', async () => {
    const launcherFn = createFailingLauncher(['documentation-writer']);
    env = await setupFlowTest(launcherFn);

    await expect(launchDocWriter(env.flowCtx)).rejects.toThrow(/Phase 6.*failed/);
  });
});

// ─── Phase 4 — Planning (scaffold verification, adjudicator heuristic) ──────

import { launchMigrationPlanner } from '../../../src/flow/steps/planning.js';

describe('launchMigrationPlanner — extended', () => {
  it('fails planning when requested adjudication fails', async () => {
    const launcherFn = createFailingLauncher(['adjudicator']);
    env = await setupFlowTest(launcherFn);
    await writeFile(env.ctx.paths.competingStrategiesFile, '# Competing strategies');

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow(/Phase 3.*failed/);
    expect(env.checkpoint.getCompletedPhases()).not.toContain(3);
  });

  it('should detect strategy-* variant artifacts and log warning', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    // Write a strategy variant file in planning directory
    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    await writeFile(join(planningDir, 'strategy-monolith.md'), '# Strategy A');

    const warnSpy = vi.spyOn(env.logger, 'warn');

    await launchMigrationPlanner(env.flowCtx);

    const strategyWarning = warnSpy.mock.calls.find(
      c => typeof c[0] === 'string' && c[0].includes('strategy-*'),
    );
    expect(strategyWarning).toBeDefined();
  });

  it('should skip scaffold when compilation-units.json is absent', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    const infoSpy = vi.spyOn(env.logger, 'info');

    await launchMigrationPlanner(env.flowCtx);

    const scaffoldSkipLog = infoSpy.mock.calls.find(
      c => typeof c[0] === 'string' && c[0].includes('skipping scaffold'),
    );
    expect(scaffoldSkipLog).toBeDefined();
  });

  it('should fail required scaffold generation', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn);

    // Write invalid JSON for compilation-units
    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    await writeFile(join(planningDir, 'compilation-units.json'), 'not json');

    await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow(
      /Failed to re-project task graph/,
    );
    expect(await env.ctx.targetChanges.has('phase-3-scaffold')).toBe(false);
  });

  it('should verify scaffold builds when buildCommand is configured', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      target: {
        language: 'typescript',
        outputPath: join(tmpdir(), `aamf-scaffold-build-${Date.now()}`),
        buildCommand: 'npm run build',
      },
    });

    await mkdir(env.ctx.config.target.outputPath, { recursive: true });

    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    await writeFile(
      join(planningDir, 'compilation-units.json'),
      JSON.stringify([{
        id: 'cu-1',
        sourceFiles: ['src/main.py'],
        targetFiles: ['src/main.ts'],
        targetPath: 'packages/main',
        dependencies: [],
        dependsOn: [],
      }]),
    );

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      const result = await launchMigrationPlanner(env.flowCtx);
      expect(result.success).toBe(true);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should fail and roll back when scaffold build verification fails', async () => {
    const launcherFn = createMockLauncher();
    env = await setupFlowTest(launcherFn, {
      target: {
        language: 'typescript',
        outputPath: join(tmpdir(), `aamf-scaffold-fail-${Date.now()}`),
        buildCommand: 'npm run build',
      },
    });

    await mkdir(env.ctx.config.target.outputPath, { recursive: true });

    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });

    await writeFile(
      join(planningDir, 'compilation-units.json'),
      JSON.stringify([{
        id: 'cu-1',
        name: 'Main',
        sourceFiles: ['src/main.py'],
        targetPath: 'packages/main',
        dependsOn: [],
      }]),
    );

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 1, stdout: '', stderr: 'compile error', killed: false, duration: 0,
    });

    try {
      await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow(
        /Scaffold build verification failed/,
      );
      expect(await env.ctx.targetChanges.has('phase-3-scaffold')).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should verify scaffold build even when scaffold files already exist (filesCreated === 0)', async () => {
    const launcherFn = createMockLauncher();
    const outDir = join(tmpdir(), `aamf-scaffold-existing-${Date.now()}`);
    env = await setupFlowTest(launcherFn, {
      target: {
        language: 'typescript',
        outputPath: outDir,
        buildCommand: 'npm run build',
      },
    });

    await mkdir(outDir, { recursive: true });
    const planningDir = env.ctx.paths.artifactsPlanningDir;
    await mkdir(planningDir, { recursive: true });
    await writeFile(
      join(planningDir, 'compilation-units.json'),
      JSON.stringify([{
        id: 'cu-1',
        name: 'Main',
        sourceFiles: ['src/main.py'],
        targetPath: 'packages/main',
        dependsOn: [],
      }]),
    );

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      // First run creates scaffold files and passes build verification
      const first = await launchMigrationPlanner(env.flowCtx);
      expect(first.success).toBe(true);
      expect(spawnSpy).toHaveBeenCalledTimes(1);

      // Second run skips creating files (filesCreated === 0) yet MUST still verify build
      spawnSpy.mockResolvedValueOnce({
        exitCode: 1, stdout: '', stderr: 'broken workspace', killed: false, duration: 0,
      });
      await expect(launchMigrationPlanner(env.flowCtx)).rejects.toThrow(
        /Scaffold build verification failed/,
      );
      expect(spawnSpy).toHaveBeenCalledTimes(2);
    } finally {
      spawnSpy.mockRestore();
    }
  });
});

// ─── Phase 7 — Idiomatic Refactor: failure + format/lint ─────────────────────

import { runIdiomaticRefactorPipeline } from '../../../src/flow/steps/idiomatic-refactor.js';

describe('runIdiomaticRefactorPipeline — failure paths', () => {
  it('should fail when a required reviewer chunk fails', async () => {
    const launcherFn = createFailingLauncher(['idiomatic-reviewer']);
    env = await setupFlowTest(launcherFn);

    await expect(runIdiomaticRefactorPipeline(env.flowCtx)).rejects.toThrow(/Phase 7.*failed/);
  });

  it('should fail when a required reviewer omits structured issues', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return {
          extensions: { outputParsed: false, structuredOutput: { issues: [{ file: 'a.ts', issue: 'test' }] } },
        };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);

    await expect(runIdiomaticRefactorPipeline(env.flowCtx)).rejects.toThrow(/Phase 7.*failed/);
  });

  it('should throw when idiomatic-planner fails', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            issues: [{ file: 'src/a.ts', issue: 'test', suggestion: 'fix' }],
          } },
        };
      }
      if (inv.agent === 'idiomatic-planner') {
        return { exitCode: 1, success: false, error: 'planning failed' };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);

    await expect(runIdiomaticRefactorPipeline(env.flowCtx)).rejects.toThrow(/Phase 7.*failed/);
  });

  it('should run format command when configured and refactorer succeeds', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            issues: [{ file: 'src/a.ts', issue: 'test', suggestion: 'fix' }],
          } },
        };
      }
      if (inv.agent === 'idiomatic-planner') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            tasks: [{
              id: 'idiomatic-1', name: 'Fix style',
              description: 'Fix style issues', files: ['src/a.ts'],
              issues: [{ file: 'src/a.ts', location: '1-5', issue: 'test', suggestion: 'fix' }],
              dependencies: [],
            }],
          } },
        };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn, {
      target: {
        language: 'typescript',
        outputPath: '/tmp/target',
        formatCommand: 'prettier --write .',
      },
    });

    const spawnMod = await import('../../../src/util/process.js');
    const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
      exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
    });

    try {
      const result = await runIdiomaticRefactorPipeline(env.flowCtx);
      expect(result).toEqual({ tasksCompleted: 1 });
      // Format should have been invoked
      expect(spawnSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should not checkpoint a failed refactor task as completed', async () => {
    const launcherFn = createMockLauncher((inv) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            issues: [{ file: 'src/a.ts', location: '1', issue: 'test', suggestion: 'fix', details: 'details' }],
          } },
        };
      }
      if (inv.agent === 'idiomatic-planner') {
        return {
          extensions: { outputParsed: true, structuredOutput: {
            tasks: [{
              id: 'idiomatic-1', name: 'Fix style', description: 'Fix style', files: ['src/a.ts'],
              issues: [{ file: 'src/a.ts', location: '1', issue: 'test', suggestion: 'fix' }],
              dependencies: [],
            }],
          } },
        };
      }
      if (inv.agent === 'idiomatic-refactorer') {
        return { exitCode: 1, success: false, error: 'refactor failed' };
      }
      return {};
    });
    env = await setupFlowTest(launcherFn);

    await expect(runIdiomaticRefactorPipeline(env.flowCtx)).rejects.toThrow(/Phase 7.*failed/);
    expect(
      env.checkpoint.getState().subflowCheckpoints?.['phase-7-refactor:iter-0']?.snapshot.completedExecutionIds ?? [],
    ).not.toContain('phase-7-idiomatic-batches/batch-0-idiomatic-1');
  });

  it('serializes otherwise-independent idiomatic tasks that edit the same file', async () => {
    let active = 0;
    let peak = 0;
    const launcherFn = async (inv: import('../../../src/agents/types.js').AgentInvocation) => {
      if (inv.agent === 'idiomatic-reviewer') {
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          extensions: { outputParsed: true, structuredOutput: {
            issues: [
              { file: 'src/a.ts', location: '1', issue: 'one', suggestion: 'fix', details: 'one' },
              { file: 'src/a.ts', location: '2', issue: 'two', suggestion: 'fix', details: 'two' },
            ],
          } },
        });
      }
      if (inv.agent === 'idiomatic-planner') {
        const task = (id: string, issue: string) => ({
          id, name: id, description: issue, files: ['src/a.ts'],
          issues: [{ file: 'src/a.ts', location: '1', issue, suggestion: 'fix' }],
          dependencies: [],
        });
        return makeAgentResult({
          agent: inv.agent,
          extensions: { outputParsed: true, structuredOutput: {
            tasks: [task('idiomatic-1', 'one'), task('idiomatic-2', 'two')],
          } },
        });
      }
      if (inv.agent === 'idiomatic-refactorer') {
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active--;
      }
      return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
    };
    env = await setupFlowTest(launcherFn, { execution: { maxParallelAgents: 2 } });

    await runIdiomaticRefactorPipeline(env.flowCtx);

    expect(peak).toBe(1);
  });
});
