import { afterEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CheckpointCorruptionError,
  CheckpointManager,
  MigrationIdentityMismatchError,
} from '../../src/core/checkpoint.js';
import { ActiveMigrationRunError } from '../../src/core/run-lock.js';
import { MigrationRuntime } from '../../src/core/runtime.js';
import { buildRuntimePaths } from '../../src/core/runtime-paths.js';
import { TargetChangeSetManager } from '../../src/core/target-change-set.js';
import { TargetIndexer } from '../../src/core/target-indexer.js';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import { PHASE } from '../../src/flow/phases.js';
import { startTargetKbServer } from '../../src/flow/steps/kb-server-lifecycle.js';
import {
  checkParityResult,
  getParityIssueSummary,
  hasNonMinorParityIssues,
} from '../../src/flow/steps/parity-helpers.js';
import {
  resolveIndexedTargetFiles,
  rollbackPhaseCandidate,
  updateTargetIndex,
} from '../../src/flow/steps/shared.js';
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
  await Promise.all(
    temporaryRoots.splice(0).map(root =>
      rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    ),
  );
});

async function parseMcpResponseBody(res: Response): Promise<Record<string, unknown>> {
  const contentType = res.headers.get('content-type') ?? '';
  const text = await res.text();
  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice('data:'.length).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    if (!last) throw new Error(`Empty SSE MCP response: ${text}`);
    return JSON.parse(last) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

async function queryLoreHttpSearch(url: string, query: string): Promise<string> {
  const initRes = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'aamf-chaos-test', version: '1.0.0' },
      },
    }),
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get('mcp-session-id');
  expect(sessionId).toBeTruthy();
  await initRes.text();

  const callRes = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'mcp-session-id': sessionId!,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'lore_search',
        arguments: { query },
      },
    }),
  });
  expect(callRes.status).toBe(200);
  const payload = await parseMcpResponseBody(callRes);
  const result = payload.result as { content?: Array<{ text?: string }> } | undefined;
  return (result?.content ?? []).map(item => item.text ?? '').join('\n');
}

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

  it(
    'boundary 7 (crash between accept/markPublished and Cadre post-node checkpoint save): resumes idempotently with zero duplicate commits',
    async () => {
      // Case 7a: crash right after durable `accept()` (before Git publish & Cadre checkpoint save)
      // Case 7b: crash right after `markPublished()` (Git commit exists, before `release()` & Cadre checkpoint save)
      for (const crashPoint of ['after-accept', 'after-publish'] as const) {
        const fixture = await createCompiledSimulationFixture({
          projectName: `chaos-tx-${crashPoint}`,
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
        const phase3CommitCount = Number(gitExec(fixture.targetDir, 'rev-list', '--count', 'HEAD'));

        let crashedOnce = false;
        let crashedScope: string | undefined;
        if (crashPoint === 'after-accept') {
          const origAccept = Object.getOwnPropertyDescriptor(
            TargetChangeSetManager.prototype,
            'accept',
          )!.value as TargetChangeSetManager['accept'];
          vi.spyOn(TargetChangeSetManager.prototype, 'accept').mockImplementation(async function (
            this: TargetChangeSetManager,
            scopeId,
            options,
          ) {
            const result = await origAccept.call(this, scopeId, options);
            if (!crashedOnce && scopeId.startsWith('phase-4-task-')) {
              crashedOnce = true;
              crashedScope = scopeId;
              throw new Error('simulated process crash between accept() and publish/checkpoint');
            }
            return result;
          });
        } else {
          const origRelease = Object.getOwnPropertyDescriptor(
            TargetChangeSetManager.prototype,
            'release',
          )!.value as TargetChangeSetManager['release'];
          vi.spyOn(TargetChangeSetManager.prototype, 'release').mockImplementation(async function (
            this: TargetChangeSetManager,
            scopeId,
          ) {
            if (!crashedOnce && scopeId.startsWith('phase-4-task-')) {
              crashedOnce = true;
              crashedScope = scopeId;
              throw new Error('simulated process crash between markPublished() and release/checkpoint');
            }
            return origRelease.call(this, scopeId);
          });
        }

        const crashingRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
        await crashingRun.initialize({
          configPath: fixture.configPath,
          resume: true,
          logLevel: 'error',
          silentConsole: true,
        });
        const crashedResult = await crashingRun.run();
        expect(crashedOnce).toBe(true);
        expect(crashedScope).toBeDefined();
        expect(crashedResult.success).toBe(false);

        const paths = buildRuntimePaths(fixture.root, fixture.projectName);
        const probeLogger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });
        const txInspector = new TargetChangeSetManager(fixture.targetDir, paths.stateDir, probeLogger);
        const journalBeforeResume = await txInspector.getJournalEntry(crashedScope!);
        expect(journalBeforeResume?.status).toBe(crashPoint === 'after-accept' ? 'accepted' : 'published');
        if (crashPoint === 'after-publish') {
          expect(Number(gitExec(fixture.targetDir, 'rev-list', '--count', 'HEAD'))).toBe(phase3CommitCount + 1);
        }
        await probeLogger.flush();

        // Restore spies and resume through real MigrationRuntime.run()
        vi.restoreAllMocks();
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
        expect(resumed.phases.some(p => (p.error ?? '').includes('Cannot accept unknown target transaction'))).toBe(false);
        expect(gitExec(fixture.targetDir, 'status', '--porcelain')).toBe('');

        // Verify ZERO duplicate task commits exist in target git history.
        const commitSubjects = gitExec(fixture.targetDir, 'log', '--format=%s').split('\n').filter(Boolean);
        const crashedTaskId = crashedScope!.replace(/^phase-4-task-/, '');
        const taskCommits = commitSubjects.filter(subject => subject.includes(crashedTaskId));
        expect(taskCommits).toHaveLength(1);
        expect(new Set(commitSubjects).size).toBe(commitSubjects.length);

        verifyTargetBuildAndTests(fixture.targetDir, fixture.buildCommand, fixture.testCommand);
      }
    },
    90_000,
  );

  it(
    'boundary 8 (same-process rollback + targetKbServer resurrection): serves fresh symbols over real HTTP MCP and drops rolled-back & deleted symbols',
    async () => {
      const fixture = await createCompiledSimulationFixture({
        projectName: 'chaos-target-kb-resurrect',
        executionMode: 'per-task',
        git: false,
        idiomaticRefactor: false,
        withOracle: false,
      });
      temporaryRoots.push(fixture.root);
      await mkdir(join(fixture.targetDir, 'src'), { recursive: true });
      await writeFile(
        join(fixture.targetDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
          },
          include: ['src'],
        }),
        'utf-8',
      );

      const paths = buildRuntimePaths(fixture.root, fixture.projectName);
      await mkdir(paths.stateDir, { recursive: true });
      await mkdir(paths.logsRuntimeDir, { recursive: true });
      const logger = new Logger({ logDir: paths.logsRuntimeDir, level: 'error', console: false });

      const targetIndexer = new TargetIndexer(paths.kbTargetDbFile, fixture.targetDir, logger, undefined, {
        scip: true,
        execution: { allowSubprocessExecution: true },
      });
      const targetChanges = new TargetChangeSetManager(fixture.targetDir, paths.stateDir, logger);
      const checkpoint = new CheckpointManager(paths.root, logger);
      await checkpoint.load(fixture.projectName, { fresh: true });

      const ctx = {
        config: {
          projectName: fixture.projectName,
          source: { path: fixture.sourceDir, language: 'python' },
          target: { language: 'typescript', outputPath: fixture.targetDir },
          options: {
            maxParallelAgents: 2,
            kbIndex: { logLevel: 'error' },
          },
        },
        projectRoot: fixture.root,
        paths,
        logger,
        checkpoint,
        targetIndexer,
        targetChanges,
        gitLimiter: <T>(fn: () => Promise<T>) => fn(),
        signal: new AbortController().signal,
      } as unknown as MigrationFlowContext;

      // Exact same persistent callback wiring used by MigrationRuntime.run()
      targetIndexer.setOnBuildReady(async () => {
        if (!ctx.targetKbServer) {
          await startTargetKbServer(ctx);
        }
      });

      try {
        // (a) Initial build indexes alphaInitialSymbol and automatically starts targetKbServer.
        const alphaPath = join(fixture.targetDir, 'src', 'alpha.ts');
        await writeFile(alphaPath, 'export function alphaInitialSymbol(): number { return 101; }\n', 'utf-8');
        await targetIndexer.build({ scip: true });

        expect(ctx.targetKbServer).toBeDefined();
        const initialPort = ctx.targetKbServer!.port;
        const initialSearch = await queryLoreHttpSearch(ctx.targetKbServer!.url, 'alphaInitialSymbol');
        expect(initialSearch).toContain('alphaInitialSymbol');

        // (b) Begin a transaction, write a ghost symbol, then trigger same-process rollback.
        const ghostPath = join(fixture.targetDir, 'src', 'ghost.ts');
        await targetChanges.begin('task-rollback');
        await writeFile(ghostPath, 'export function rolledBackGhostSymbol(): number { return 666; }\n', 'utf-8');
        await rollbackPhaseCandidate(ctx, 'task-rollback', PHASE.MIGRATION);

        expect(ctx.targetKbServer).toBeUndefined();
        expect(targetIndexer.isBuilt).toBe(false);
        expect(await fileExists(ghostPath)).toBe(false);

        // (c) Same-process accepted diff with BOTH a newly created file AND a deleted file:
        //     must resurrect targetKbServer, serve betaResurrectedSymbol, and drop deleted alphaInitialSymbol.
        const betaPath = join(fixture.targetDir, 'src', 'beta.ts');
        await targetChanges.begin('task-resurrect');
        await writeFile(betaPath, 'export function betaResurrectedSymbol(): number { return 202; }\n', 'utf-8');
        await unlink(alphaPath);
        const accepted = await targetChanges.accept('task-resurrect', { releaseImmediately: true });

        const indexedFiles = resolveIndexedTargetFiles(ctx, accepted.changedPaths);
        await updateTargetIndex(ctx, indexedFiles, 'same-process resurrection index update');

        expect(ctx.targetKbServer).toBeDefined();
        expect(ctx.targetKbServer!.port).not.toBeNull();
        expect(initialPort).not.toBeNull();

        const betaSearch = await queryLoreHttpSearch(ctx.targetKbServer!.url, 'betaResurrectedSymbol');
        expect(betaSearch).toContain('betaResurrectedSymbol');

        const deletedSearch = await queryLoreHttpSearch(ctx.targetKbServer!.url, 'alphaInitialSymbol');
        expect(deletedSearch).not.toContain('alphaInitialSymbol');

        const ghostSearch = await queryLoreHttpSearch(ctx.targetKbServer!.url, 'rolledBackGhostSymbol');
        expect(ghostSearch).not.toContain('rolledBackGhostSymbol');
      } finally {
        await ctx.targetKbServer?.stop().catch(() => {});
        await logger.flush();
      }
    },
    30_000,
  );

  it(
    'boundary 9 (fail-closed resume & migration identity enforcement): recovers from backup, rejects double corruption, and rejects target.outputPath drift',
    async () => {
      const fixture = await createCompiledSimulationFixture({
        projectName: 'chaos-fail-closed-resume',
        executionMode: 'per-task',
        maxParallelAgents: 1,
        git: false,
        idiomaticRefactor: false,
        withOracle: false,
      });
      temporaryRoots.push(fixture.root);

      // Run through Phase 1 so both checkpoint.json and checkpoint.backup.json exist.
      const initialRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
      await initialRun.initialize({ configPath: fixture.configPath, phase: 1, logLevel: 'error', silentConsole: true });
      expect((await initialRun.run()).success).toBe(true);

      const paths = buildRuntimePaths(fixture.root, fixture.projectName);
      expect(await fileExists(paths.checkpointFile)).toBe(true);
      expect(await fileExists(paths.checkpointBackupFile)).toBe(true);
      const validBackupSnapshot = await readFile(paths.checkpointBackupFile, 'utf-8');

      // 9a. Primary checkpoint.json missing while checkpoint.backup.json exists -> resumes cleanly from backup.
      await rm(paths.checkpointFile, { force: true });
      expect(await fileExists(paths.checkpointFile)).toBe(false);

      const backupResumeLauncher = new CompiledScriptedLauncher();
      const backupResumeRun = new MigrationRuntime({ createAgentLauncher: () => backupResumeLauncher });
      await backupResumeRun.initialize({
        configPath: fixture.configPath,
        resume: true,
        phase: 2,
        logLevel: 'error',
        silentConsole: true,
      });
      const backupResumed = await backupResumeRun.run();
      expect(backupResumed.success).toBe(true);
      expect(backupResumeLauncher.invocations.some(inv => inv.agent === 'knowledge-builder')).toBe(true);
      expect(await fileExists(paths.checkpointFile)).toBe(true);

      // 9b. Both checkpoint.json and checkpoint.backup.json corrupted -> fails closed with CheckpointCorruptionError.
      await writeFile(paths.checkpointFile, '{corrupted-primary', 'utf-8');
      await writeFile(paths.checkpointBackupFile, '{corrupted-backup', 'utf-8');

      const corruptRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
      await corruptRun.initialize({
        configPath: fixture.configPath,
        resume: true,
        logLevel: 'error',
        silentConsole: true,
      });
      await expect(corruptRun.run()).rejects.toThrow(CheckpointCorruptionError);

      // 9c. Restore valid checkpoint, then change target.outputPath -> fails fast with MigrationIdentityMismatchError.
      await writeFile(paths.checkpointFile, validBackupSnapshot, 'utf-8');
      await writeFile(paths.checkpointBackupFile, validBackupSnapshot, 'utf-8');
      const rawCfg = JSON.parse(await readFile(fixture.configPath, 'utf-8')) as {
        target: { outputPath: string };
      };
      rawCfg.target.outputPath = './target-relocated';
      const driftedConfigPath = join(fixture.root, 'migration-drifted.config.json');
      await writeFile(driftedConfigPath, JSON.stringify(rawCfg, null, 2), 'utf-8');

      const driftedRun = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
      await driftedRun.initialize({
        configPath: driftedConfigPath,
        resume: true,
        logLevel: 'error',
        silentConsole: true,
      });
      await expect(driftedRun.run()).rejects.toThrow(MigrationIdentityMismatchError);
    },
    60_000,
  );

  it(
    'boundary 10 (concurrent MigrationRunLock contention): second MigrationRuntime rejects with ActiveMigrationRunError while first completes cleanly',
    async () => {
      const fixture = await createCompiledSimulationFixture({
        projectName: 'chaos-run-lock',
        executionMode: 'per-task',
        maxParallelAgents: 1,
        git: false,
        idiomaticRefactor: false,
        withOracle: false,
      });
      temporaryRoots.push(fixture.root);

      let notifyHoldingLock: (() => void) | undefined;
      const firstIsHoldingLock = new Promise<void>((resolve) => {
        notifyHoldingLock = resolve;
      });
      let releaseFirstRun: (() => void) | undefined;
      const allowFirstToProceed = new Promise<void>((resolve) => {
        releaseFirstRun = resolve;
      });

      const firstLauncher = new CompiledScriptedLauncher({
        beforeComplete: async (invocation) => {
          if (invocation.agent === 'knowledge-builder') {
            notifyHoldingLock?.();
            await allowFirstToProceed;
          }
        },
      });

      const firstRuntime = new MigrationRuntime({ createAgentLauncher: () => firstLauncher });
      await firstRuntime.initialize({
        configPath: fixture.configPath,
        phase: 2,
        logLevel: 'error',
        silentConsole: true,
      });

      const secondRuntime = new MigrationRuntime({ createAgentLauncher: () => new CompiledScriptedLauncher() });
      await secondRuntime.initialize({
        configPath: fixture.configPath,
        phase: 2,
        logLevel: 'error',
        silentConsole: true,
      });

      const firstPromise = firstRuntime.run();
      await firstIsHoldingLock;

      // Second concurrent runtime MUST immediately reject with ActiveMigrationRunError.
      await expect(secondRuntime.run()).rejects.toThrow(ActiveMigrationRunError);

      // Release first runtime and verify it finishes cleanly and releases its run lock.
      releaseFirstRun?.();
      const firstResult = await firstPromise;
      expect(firstResult.success).toBe(true);

      const paths = buildRuntimePaths(fixture.root, fixture.projectName);
      expect(await fileExists(paths.runLockFile)).toBe(false);
    },
    60_000,
  );
});
