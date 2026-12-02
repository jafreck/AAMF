import { afterEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CheckpointManager } from '../../src/core/checkpoint.js';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import {
  checkParityResult,
  getParityIssueSummary,
  hasNonMinorParityIssues,
} from '../../src/flow/steps/parity-helpers.js';
import { Logger } from '../../src/logging/logger.js';
import { fileExists } from '../../src/util/fs.js';
import {
  CompiledScriptedLauncher,
  IDIOMATIC_BOUNDS_TS,
  createCompiledSimulationFixture,
  gitExec,
  initTargetGitRepo,
} from '../helpers/compiled-simulation-harness.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function verifyTargetBuildAndTests(targetDir: string, buildCommand: string, testCommand: string): void {
  execSync(buildCommand, { cwd: targetDir, stdio: 'pipe' });
  execSync(testCommand, { cwd: targetDir, stdio: 'pipe' });
}

describe('crash-at-every-boundary fault-injection & resume chaos suite', () => {
  it('boundary 1 (mid-Phase 3): rolls back on adjudicator failure and resumes cleanly through Phase 8', async () => {
    const fixture = await createCompiledSimulationFixture({
      projectName: 'chaos-phase3',
      executionMode: 'per-task',
      maxParallelAgents: 1,
      maxRetriesPerTask: 1,
      git: true,
      idiomaticRefactor: true,
      withOracle: true,
    });
    temporaryRoots.push(fixture.root);
    const baselineHead = await initTargetGitRepo(fixture.targetDir);

    const failingLauncher = new CompiledScriptedLauncher({
      fail: (invocation) =>
        invocation.agent === 'adjudicator' && invocation.phase === 3
          ? 'injected mid-Phase-3 adjudicator crash'
          : undefined,
    });
    const firstRun = new MigrationRuntime({ createAgentLauncher: () => failingLauncher });
    await firstRun.initialize({ configPath: fixture.configPath, logLevel: 'error', silentConsole: true });
    const failed = await firstRun.run();

    expect(failed.success).toBe(false);
    expect(failed.phases).toContainEqual(expect.objectContaining({ phase: 3, success: false }));
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(baselineHead);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    expect(await fileExists(join(fixture.targetDir, 'packages', 'core', 'package.json'))).toBe(false);

    const resumeLauncher = new CompiledScriptedLauncher();
    const resumedRun = new MigrationRuntime({ createAgentLauncher: () => resumeLauncher });
    await resumedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const resumed = await resumedRun.run();

    expect(resumed.success).toBe(true);
    expect(resumeLauncher.invocations.every(inv => inv.phase >= 3)).toBe(true);
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).not.toBe(baselineHead);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    verifyTargetBuildAndTests(fixture.targetDir, fixture.buildCommand, fixture.testCommand);
  }, 60_000);

  it('boundary 2 (mid-Phase 4 task): rolls back git-tree on test-writer failure and resumes cleanly', async () => {
    const fixture = await createCompiledSimulationFixture({
      projectName: 'chaos-phase4-task',
      executionMode: 'per-task',
      maxParallelAgents: 1,
      maxRetriesPerTask: 1,
      git: true,
      idiomaticRefactor: false,
      withOracle: true,
    });
    temporaryRoots.push(fixture.root);
    await initTargetGitRepo(fixture.targetDir);

    const setupRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
    await setupRun.initialize({ configPath: fixture.configPath, phase: 3, logLevel: 'error', silentConsole: true });
    expect((await setupRun.run()).success).toBe(true);
    const phase3Head = gitExec(fixture.targetDir, 'rev-parse', 'HEAD');
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');

    const writtenByMigrator: string[] = [];
    const failingLauncher = new CompiledScriptedLauncher({
      beforeComplete: (invocation, context) => {
        if (invocation.agent === 'code-migrator' && invocation.phase === 4) {
          const targets = (context.payload?.targetFiles ?? []) as string[];
          writtenByMigrator.push(...targets);
        }
      },
      fail: (invocation) =>
        invocation.agent === 'test-writer' && invocation.phase === 4
          ? 'injected mid-Phase-4 test-writer failure'
          : undefined,
    });
    const crashedRun = new MigrationRuntime({ createAgentLauncher: () => failingLauncher });
    await crashedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const failed = await crashedRun.run();

    expect(failed.success).toBe(false);
    expect(failed.phases).toContainEqual(expect.objectContaining({ phase: 4, success: false }));
    expect(writtenByMigrator.length).toBeGreaterThan(0);
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(phase3Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    for (const file of writtenByMigrator) {
      expect(await fileExists(file)).toBe(false);
    }

    const resumeLauncher = new CompiledScriptedLauncher();
    const resumedRun = new MigrationRuntime({ createAgentLauncher: () => resumeLauncher });
    await resumedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const resumed = await resumedRun.run();

    expect(resumed.success).toBe(true);
    expect(resumeLauncher.invocations.every(inv => inv.phase >= 4)).toBe(true);
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).not.toBe(phase3Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    verifyTargetBuildAndTests(fixture.targetDir, fixture.buildCommand, fixture.testCommand);
  }, 60_000);

  it('boundary 3 (mid-Phase 4 parity → parity-gate): persists parityResults across crash without log scraping and resolves on resume', async () => {
    const fixture = await createCompiledSimulationFixture({
      projectName: 'chaos-phase4-parity',
      executionMode: 'per-task',
      maxParallelAgents: 1,
      maxRetriesPerTask: 1,
      git: true,
      idiomaticRefactor: false,
      withOracle: true,
    });
    temporaryRoots.push(fixture.root);
    await initTargetGitRepo(fixture.targetDir);

    const setupRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
    await setupRun.initialize({ configPath: fixture.configPath, phase: 3, logLevel: 'error', silentConsole: true });
    expect((await setupRun.run()).success).toBe(true);
    const phase3Head = gitExec(fixture.targetDir, 'rev-parse', 'HEAD');

    let blockedTaskId: string | undefined;
    const blockingIssueDescription = 'Injected blocking parity mismatch on first task';

    const crashingLauncher = new CompiledScriptedLauncher({
      structuredOutput: (invocation, _context, _idx, defaultOutput) => {
        if (invocation.agent === 'parity-verifier' && invocation.phase === 4 && !blockedTaskId) {
          blockedTaskId = invocation.workItemId;
          return {
            ...defaultOutput,
            parity: 'fail',
            issues: [
              {
                severity: 'major',
                description: blockingIssueDescription,
                details: 'Simulated behavioral gap between legacy and target implementation.',
                sourceLocation: 'core/parity.py:1',
              },
            ],
          };
        }
        return defaultOutput;
      },
      fail: (invocation) =>
        invocation.agent === 'parity-failure-resolver' && invocation.workItemId === blockedTaskId
          ? 'simulated crash entering parity-gate recovery'
          : undefined,
    });

    const crashedRun = new MigrationRuntime({ createAgentLauncher: () => crashingLauncher });
    await crashedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const failed = await crashedRun.run();

    expect(failed.success).toBe(false);
    expect(blockedTaskId).toBeDefined();
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(phase3Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');

    // Delete ALL agent log files before inspection & resume to prove log scraping is not used.
    const paths = buildRuntimePaths(fixture.root, fixture.projectName);
    await rm(paths.logsAgentsDir, { recursive: true, force: true });
    expect(await fileExists(paths.logsAgentsDir)).toBe(false);

    // Load a fresh CheckpointManager: rolling back the failed task invalidated its
    // native Phase 4 execution scope AND cleared stale parityResults for the reverted files.
    const probeLogger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });
    const freshCheckpoint = new CheckpointManager(paths.root, probeLogger);
    await freshCheckpoint.load(fixture.projectName, { readOnly: true });
    expect(freshCheckpoint.getParityResult(blockedTaskId!)).toBeUndefined();
    const phase4Ids = freshCheckpoint.getState().subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds ?? [];
    expect(phase4Ids.some(id => id.includes(`${blockedTaskId}/`))).toBe(false);

    // Also verify structured parity results persist & reload purely from checkpoint.json without log scraping
    await freshCheckpoint.setParityResult(blockedTaskId!, {
      status: 'completed',
      parity: 'fail',
      issues: [{ severity: 'major', description: blockingIssueDescription, details: 'details', sourceLocation: 'core/parity.py:1' }],
    });
    const reloadedCheckpoint = new CheckpointManager(paths.root, probeLogger);
    await reloadedCheckpoint.load(fixture.projectName, { readOnly: true });
    const probeCtx = {
      checkpoint: reloadedCheckpoint,
      parityResults: new Map(),
      paths,
      logger: probeLogger,
    } as unknown as MigrationFlowContext;
    expect(checkParityResult(probeCtx, blockedTaskId!)).toBe(false);
    expect(hasNonMinorParityIssues(probeCtx, blockedTaskId!)).toBe(true);
    expect(getParityIssueSummary(probeCtx, blockedTaskId!)).toContain(blockingIssueDescription);
    await probeLogger.flush();

    // Resume: first parity check on blockedTaskId reports the issue, resolver fixes it,
    // second parity check passes, and the entire migration completes cleanly.
    let resumeParityCallsForTask = 0;
    const resumeLauncher = new CompiledScriptedLauncher({
      structuredOutput: (invocation, _context, _idx, defaultOutput) => {
        if (invocation.agent === 'parity-verifier' && invocation.workItemId === blockedTaskId) {
          resumeParityCallsForTask++;
          if (resumeParityCallsForTask === 1) {
            return {
              ...defaultOutput,
              parity: 'fail',
              issues: [
                {
                  severity: 'major',
                  description: blockingIssueDescription,
                  details: 'Resolved during parity-gate recovery.',
                  sourceLocation: 'core/parity.py:1',
                },
              ],
            };
          }
        }
        return defaultOutput;
      },
    });

    const resumedRun = new MigrationRuntime({ createAgentLauncher: () => resumeLauncher });
    await resumedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const resumed = await resumedRun.run();

    expect(resumed.success).toBe(true);
    expect(resumeLauncher.invocations.some(inv => inv.agent === 'parity-failure-resolver')).toBe(true);
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).not.toBe(phase3Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    verifyTargetBuildAndTests(fixture.targetDir, fixture.buildCommand, fixture.testCommand);
  }, 60_000);

  it('boundary 4 (mid-Phase 5): rolls back dirty fix candidate on Phase 5 failure and resumes cleanly', async () => {
    const fixture = await createCompiledSimulationFixture({
      projectName: 'chaos-phase5',
      executionMode: 'per-task',
      maxParallelAgents: 1,
      maxRetriesPerTask: 1,
      git: true,
      idiomaticRefactor: false,
      withOracle: true,
    });
    temporaryRoots.push(fixture.root);
    await initTargetGitRepo(fixture.targetDir);

    const setupRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
    await setupRun.initialize({ configPath: fixture.configPath, phase: 4, logLevel: 'error', silentConsole: true });
    expect((await setupRun.run()).success).toBe(true);
    const phase4Head = gitExec(fixture.targetDir, 'rev-parse', 'HEAD');
    const boundsPath = join(fixture.targetDir, 'packages', 'core', 'src', 'core', 'bounds.ts');
    const prePhase5Bounds = await readFile(boundsPath, 'utf-8');

    const failingLauncher = new CompiledScriptedLauncher({
      structuredOutput: (invocation, _context, _idx, defaultOutput) => {
        if (invocation.agent === 'final-parity-checker' && invocation.workItemId === 'core') {
          return {
            ...defaultOutput,
            fixes: [
              {
                description: 'Injected Phase 5 fix for crash testing',
                details: 'Triggers Phase 5 code-migrator fix application.',
                sourceFile: join(fixture.sourceDir, 'core', 'bounds.py'),
                targetFile: boundsPath,
                sourceLocation: 'core/bounds.py:1',
                targetLocation: 'packages/core/src/core/bounds.ts:1',
              },
            ],
          };
        }
        return defaultOutput;
      },
      beforeComplete: async (invocation) => {
        if (invocation.agent === 'code-migrator' && invocation.phase === 5) {
          // Mutate target before failing to verify git-tree rollback restores pre-Phase-5 content.
          await writeFile(boundsPath, 'export const corruptedByFailedFix = 999;\n', 'utf-8');
        }
      },
      fail: (invocation) =>
        invocation.agent === 'code-migrator' && invocation.phase === 5
          ? 'injected mid-Phase-5 fix application crash'
          : undefined,
    });

    const crashedRun = new MigrationRuntime({ createAgentLauncher: () => failingLauncher });
    await crashedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const failed = await crashedRun.run();

    expect(failed.success).toBe(false);
    expect(failed.phases).toContainEqual(expect.objectContaining({ phase: 5, success: false }));
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(phase4Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    expect(await readFile(boundsPath, 'utf-8')).toBe(prePhase5Bounds);

    const resumeLauncher = new CompiledScriptedLauncher();
    const resumedRun = new MigrationRuntime({ createAgentLauncher: () => resumeLauncher });
    await resumedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const resumed = await resumedRun.run();

    expect(resumed.success).toBe(true);
    expect(resumeLauncher.invocations.every(inv => inv.phase >= 5)).toBe(true);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    verifyTargetBuildAndTests(fixture.targetDir, fixture.buildCommand, fixture.testCommand);
  }, 60_000);

  it('boundary 5 (mid-Phase 6): rolls back broken E2E test on promotePhase6Changes failure and resumes cleanly', async () => {
    const fixture = await createCompiledSimulationFixture({
      projectName: 'chaos-phase6',
      executionMode: 'per-task',
      maxParallelAgents: 1,
      maxRetriesPerTask: 1,
      git: true,
      idiomaticRefactor: false,
      withOracle: true,
    });
    temporaryRoots.push(fixture.root);
    await initTargetGitRepo(fixture.targetDir);

    const setupRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
    await setupRun.initialize({ configPath: fixture.configPath, phase: 5, logLevel: 'error', silentConsole: true });
    expect((await setupRun.run()).success).toBe(true);
    const phase5Head = gitExec(fixture.targetDir, 'rev-parse', 'HEAD');

    const brokenE2ePath = join(fixture.targetDir, 'tests', 'e2e', 'workflow.test.mjs');
    const failingLauncher = new CompiledScriptedLauncher({
      customWrite: async (invocation) => {
        if (invocation.agent === 'test-writer' && invocation.phase === 6) {
          await mkdir(dirname(brokenE2ePath), { recursive: true });
          await writeFile(
            brokenE2ePath,
            [
              "import test from 'node:test';",
              "import assert from 'node:assert/strict';",
              "test('injected failing e2e test', () => { assert.equal(1, 2); });",
              '',
            ].join('\n'),
            'utf-8',
          );
          return [brokenE2ePath];
        }
        return undefined;
      },
    });

    const crashedRun = new MigrationRuntime({ createAgentLauncher: () => failingLauncher });
    await crashedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const failed = await crashedRun.run();

    expect(failed.success).toBe(false);
    expect(failed.phases).toContainEqual(expect.objectContaining({ phase: 6, success: false }));
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(phase5Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    expect(await fileExists(brokenE2ePath)).toBe(false);

    const resumeLauncher = new CompiledScriptedLauncher();
    const resumedRun = new MigrationRuntime({ createAgentLauncher: () => resumeLauncher });
    await resumedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const resumed = await resumedRun.run();

    expect(resumed.success).toBe(true);
    expect(resumeLauncher.invocations.every(inv => inv.phase >= 6)).toBe(true);
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).not.toBe(phase5Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    expect(await fileExists(brokenE2ePath)).toBe(true);
    verifyTargetBuildAndTests(fixture.targetDir, fixture.buildCommand, fixture.testCommand);
  }, 60_000);

  it('boundary 6 (mid-Phase 7): rolls back broken TypeScript refactor on build gate failure and resumes cleanly', async () => {
    const fixture = await createCompiledSimulationFixture({
      projectName: 'chaos-phase7',
      executionMode: 'per-task',
      maxParallelAgents: 1,
      maxRetriesPerTask: 1,
      git: true,
      idiomaticRefactor: true,
      withOracle: true,
    });
    temporaryRoots.push(fixture.root);
    await initTargetGitRepo(fixture.targetDir);

    const setupRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
    await setupRun.initialize({ configPath: fixture.configPath, phase: 6, logLevel: 'error', silentConsole: true });
    expect((await setupRun.run()).success).toBe(true);
    const phase6Head = gitExec(fixture.targetDir, 'rev-parse', 'HEAD');
    const boundsPath = join(fixture.targetDir, 'packages', 'core', 'src', 'core', 'bounds.ts');
    const prePhase7Bounds = await readFile(boundsPath, 'utf-8');

    const brokenRefactorLauncher = new CompiledScriptedLauncher({
      customWrite: async (invocation) => {
        if (invocation.agent === 'idiomatic-refactorer' && invocation.phase === 7) {
          // Introduce a real TypeScript compile error so Phase 7's build gate rejects it.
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

    const crashedRun = new MigrationRuntime({ createAgentLauncher: () => brokenRefactorLauncher });
    await crashedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const failed = await crashedRun.run();

    expect(failed.success).toBe(false);
    expect(failed.phases).toContainEqual(expect.objectContaining({ phase: 7, success: false }));
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).toBe(phase6Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    expect(await readFile(boundsPath, 'utf-8')).toBe(prePhase7Bounds);

    // Target MUST still compile and pass all tests immediately after Phase 7 rollback!
    verifyTargetBuildAndTests(fixture.targetDir, fixture.buildCommand, fixture.testCommand);

    const resumeLauncher = new CompiledScriptedLauncher();
    const resumedRun = new MigrationRuntime({ createAgentLauncher: () => resumeLauncher });
    await resumedRun.initialize({
      configPath: fixture.configPath,
      resume: true,
      logLevel: 'error',
      silentConsole: true,
    });
    const resumed = await resumedRun.run();

    expect(resumed.success).toBe(true);
    expect(resumeLauncher.invocations.every(inv => inv.phase >= 7)).toBe(true);
    expect(gitExec(fixture.targetDir, 'rev-parse', 'HEAD')).not.toBe(phase6Head);
    expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');
    expect(await readFile(boundsPath, 'utf-8')).toBe(IDIOMATIC_BOUNDS_TS);
    verifyTargetBuildAndTests(fixture.targetDir, fixture.buildCommand, fixture.testCommand);
  }, 60_000);
});
