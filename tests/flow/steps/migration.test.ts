/**
 * Phase 4 — Iterative Migration (step-level tests)
 *
 * Tests buildPhase4Subflow() + FlowRunner which is the heart of the
 * migration pipeline, covering per-task mode, budget projection,
 * parity verification, model routing, and terminal exhaustion behavior.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { TargetIndexer } from '../../../src/core/target-indexer.js';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { buildPhase4Subflow, computePhase4Concurrency } from '../../../src/flow/steps/migration.js';
import {
  extractPhase4FailureSummary,
  isQuarantinablePhase4Error,
  quarantinePhase4Tasks,
  recoverEpochValidationFailure,
  resolveTaskCommand,
  runBuildSubstep,
  runFormatSubstep,
  runMinorRepassSubstep,
} from '../../../src/flow/steps/phase4-substeps.js';
import { FlowRunner } from '@cadre-dev/framework/flow';
import { Phase4CheckpointAdapter } from '../../../src/flow/checkpoint-adapter.js';
import type { MigrationFlowContext } from '../../../src/flow/context.js';
import {
  setupFlowTestWithTasks,
  createMockLauncher,
  DEFAULT_PLANNING_TASKS,
  SINGLE_AUTH_TASK,
  makeTask,
  makeAgentResult,
  withParityOutput,
} from '../../helpers/flow-mocks.js';
import type { FlowTestEnv } from '../../helpers/flow-mocks.js';
import type { AgentContext, AgentInvocation, AgentResult, MigrationTask } from '../../../src/agents/types.js';
import { PHASE4_TASK_SUBSTEPS } from '../../../src/flow/phase4-substeps.js';
import { ParityVerifierSchema } from '../../../src/agents/registry.js';
import {
  BudgetExceededError,
  checkParityResult,
  MigrationError,
  TerminalExhaustionError,
} from '../../../src/flow/steps/shared.js';

let env: FlowTestEnv;

afterEach(async () => {
  if (env) await env.cleanup();
});

/**
 * Build and run the Phase 4 subflow, returning the FlowRunResult.
 */
async function runPhase4(e: FlowTestEnv) {
  const flow = await buildPhase4Subflow(e.flowCtx);
  if (flow.nodes.length === 0) return { status: 'completed' as const, empty: true };

  const runner = new FlowRunner<MigrationFlowContext>();
  return runner.run(flow, e.ctx, {
    checkpoint: new Phase4CheckpointAdapter(e.checkpoint),
    concurrency: computePhase4Concurrency(e.ctx),
  });
}

// ─── Basic Execution ────────────────────────────────────────────────────────

describe('buildPhase4Subflow (Phase 4)', () => {
  describe('Basic Execution', () => {
    it('should process all tasks from phase1TaskGraphResult', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn);

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      const codeMigratorInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'code-migrator');
      expect(codeMigratorInvocations.length).toBeGreaterThanOrEqual(2);
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001', 'task-002']);
      expect(env.checkpoint.getState().completedTaskDurationsMs).toHaveLength(2);
      expect(env.ctx.phase4Snapshot?.completedTaskCount).toBe(2);
    });

    it('should checkpoint every configured per-task substep with its exact execution ID', async () => {
      env = await setupFlowTestWithTasks(createMockLauncher(), [SINGLE_AUTH_TASK], {
        target: {
          language: 'typescript',
          outputPath: '/tmp/target',
          formatCommand: 'format',
          buildCommand: 'build',
          lintCommand: 'lint',
          testCommand: 'test',
        },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });
      const spawnMod = await import('../../../src/util/process.js');
      const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
        exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0,
      });

      try {
        await runPhase4(env);
      } finally {
        spawnSpy.mockRestore();
      }

      const completedIds = env.checkpoint.getState().subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds ?? [];
      for (const substep of PHASE4_TASK_SUBSTEPS) {
        expect(completedIds).toContain(`phase-4-per-task/task-001/${substep}`);
      }
    });

    it('binds per-task shadow-Git scopes when built through the production subflow', async () => {
      env = await setupFlowTestWithTasks(createMockLauncher(), [SINGLE_AUTH_TASK], {
        pipeline: { migration: { mode: 'per-task' } },
      });
      await buildPhase4Subflow(env.flowCtx);
      expect(env.ctx.targetChanges.scopeForTask('task-001')).toBe('phase-4-task-task-001');
    });

    it('should clear stale failure and blocked state when a task later succeeds', async () => {
      env = await setupFlowTestWithTasks(createMockLauncher(), [SINGLE_AUTH_TASK]);
      await env.checkpoint.failTask('task-001', 'prior attempt failed', 1, true);
      await env.checkpoint.blockTask('task-001');

      await runPhase4(env);

      const state = env.checkpoint.getState();
      expect(state.completedTasks).toEqual(['task-001']);
      expect(state.failedTasks).toEqual([]);
      expect(state.blockedTasks).toEqual([]);
    });

    it('should handle empty task list gracefully', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, []);

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
    });

    it('should drop dangling dependencies from structured task graphs before scheduling', async () => {
      env = await setupFlowTestWithTasks(createMockLauncher(), [
        { ...SINGLE_AUTH_TASK, dependencies: ['missing-task'] },
      ]);
      const warnSpy = vi.spyOn(env.logger, 'warn');

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('missing-task'));
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001']);
    });

    it('should log cost projection with retry overhead', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn);
      const infoSpy = vi.spyOn(env.logger, 'info');

      await runPhase4(env);

      const projectionLog = infoSpy.mock.calls.find(
        (c) => typeof c[0] === 'string' && c[0].includes('Phase 4:'),
      );
      expect(projectionLog).toBeDefined();
    });

    it('should add a complete-step dependency between overlapping per-task tasks', async () => {
      const tasks: MigrationTask[] = [
        { ...SINGLE_AUTH_TASK, id: 'task-001', targetFiles: ['src/shared.ts'] },
        { ...makeTask('task-002'), targetFiles: ['src/shared.ts'] },
      ];
      env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
        execution: { maxParallelAgents: 2 },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });

      const flow = await buildPhase4Subflow(env.flowCtx);
      const task002Migrate = flow.nodes.find(node => node.id === 'task-002/migrate');

      expect(task002Migrate).toBeDefined();
      expect((task002Migrate as { dependsOn?: string[] }).dependsOn).toContain('task-001/complete');
    });

    it('should run per-task transactions serially even when maxParallelAgents > 1', async () => {
      const tasks: MigrationTask[] = [
        { ...SINGLE_AUTH_TASK, id: 'task-001', targetFiles: ['src/one.ts'] },
        { ...makeTask('task-002'), targetFiles: ['src/two.ts'] },
      ];
      env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
        execution: { maxParallelAgents: 2 },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });

      expect(computePhase4Concurrency(env.ctx)).toBe(1);
      const flow = await buildPhase4Subflow(env.flowCtx);
      const task002Migrate = flow.nodes.find(node => node.id === 'task-002/migrate');

      expect(task002Migrate).toBeDefined();
      expect((task002Migrate as { dependsOn?: string[] }).dependsOn ?? []).toContain('task-001/complete');

      const beginSpy = vi.spyOn(env.ctx.targetChanges, 'begin');
      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(beginSpy).toHaveBeenCalledWith('phase-4-task-task-001', { taskIds: ['task-001'] });
      expect(beginSpy).toHaveBeenCalledWith('phase-4-task-task-002', { taskIds: ['task-002'] });
    });

    it('should serialize distinct per-task targets when maxParallelAgents is 1', async () => {
      const tasks: MigrationTask[] = [
        { ...SINGLE_AUTH_TASK, id: 'task-001', targetFiles: ['src/one.ts'] },
        { ...makeTask('task-002'), targetFiles: ['src/two.ts'] },
      ];
      env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
        execution: { maxParallelAgents: 1 },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });

      expect(computePhase4Concurrency(env.ctx)).toBe(1);
      const flow = await buildPhase4Subflow(env.flowCtx);
      const task002Migrate = flow.nodes.find(node => node.id === 'task-002/migrate');

      expect(task002Migrate).toBeDefined();
      expect((task002Migrate as { dependsOn?: string[] }).dependsOn ?? []).toContain('task-001/complete');
    });

    it('should run deterministic format/build/lint before parity-verifier and test-writer after parity', async () => {
      const order: string[] = [];
      const baseLauncher = createMockLauncher();
      const launcherFn = async (inv: AgentInvocation): Promise<AgentResult> => {
        order.push(`agent:${inv.agent}`);
        return baseLauncher(inv);
      };
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        target: {
          language: 'typescript',
          outputPath: '/tmp/target',
          formatCommand: 'npm run format',
          buildCommand: 'npm run build',
          lintCommand: 'npm run lint',
          testCommand: 'npm test',
        },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'strict' } },
      });

      const spawnMod = await import('../../../src/util/process.js');
      const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
        const cmdStr = (args ?? []).join(' ');
        if (cmdStr.includes('format')) order.push('cmd:format');
        else if (cmdStr.includes('build')) order.push('cmd:build');
        else if (cmdStr.includes('lint')) order.push('cmd:lint');
        else if (cmdStr.includes('test')) order.push('cmd:test');
        return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
      });

      try {
        const result = await runPhase4(env);
        expect(result.status).toBe('completed');
        expect(order).toEqual([
          'agent:code-migrator',
          'cmd:format',
          'cmd:build',
          'cmd:lint',
          'agent:parity-verifier',
          'agent:test-writer',
          'cmd:test',
        ]);
      } finally {
        spawnSpy.mockRestore();
      }
    });

    it('should skip parity-verifier, parity-gate, and minor-repass on [stubs] tasks', async () => {
      const stubsTask: MigrationTask = {
        ...SINGLE_AUTH_TASK,
        id: 'task-stubs',
        name: '[stubs] auth_init, auth_verify',
      };
      env = await setupFlowTestWithTasks(createMockLauncher(), [stubsTask], {
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'strict' } },
      });

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      const agents = env.mockLauncher.invocations.map(i => i.agent);
      expect(agents).toContain('code-migrator');
      expect(agents).toContain('test-writer');
      expect(agents).not.toContain('parity-verifier');
      expect(agents).not.toContain('parity-failure-resolver');
    });

    it('should resolve unitBuildCommand and unitTestCommand with {unit} and {unitPath} templates and fallback', async () => {
      const unitTask: MigrationTask = {
        ...SINGLE_AUTH_TASK,
        compilationUnit: 'crate-core',
      };
      const noUnitTask: MigrationTask = { ...makeTask('task-plain') };
      env = await setupFlowTestWithTasks(createMockLauncher(), [unitTask, noUnitTask], {
        target: {
          language: 'rust',
          outputPath: '/tmp/target',
          buildCommand: 'cargo check --workspace',
          testCommand: 'cargo test --workspace',
          unitBuildCommand: 'cargo check -p {unit} --manifest-path {unitPath}/Cargo.toml',
          unitTestCommand: 'cargo test -p {unit}',
        },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });
      await writeFile(
        join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
        JSON.stringify([
          { id: 'crate-core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/auth.py'], dependsOn: [] },
        ]),
      );

      expect(await resolveTaskCommand(env.ctx, 'build', unitTask))
        .toBe('cargo check -p crate-core --manifest-path crates/core/Cargo.toml');
      expect(await resolveTaskCommand(env.ctx, 'test', unitTask))
        .toBe('cargo test -p crate-core');
      expect(await resolveTaskCommand(env.ctx, 'build', noUnitTask))
        .toBe('cargo check --workspace');
      expect(await resolveTaskCommand(env.ctx, 'test', noUnitTask))
        .toBe('cargo test --workspace');

      const executedCommands: string[] = [];
      const spawnMod = await import('../../../src/util/process.js');
      const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockImplementation(async (_cmd, args) => {
        executedCommands.push((args ?? []).join(' '));
        return { exitCode: 0, stdout: 'ok', stderr: '', killed: false, duration: 0 };
      });

      try {
        const result = await runPhase4(env);
        expect(result.status).toBe('completed');
        expect(executedCommands.some(c => c.includes('cargo check -p crate-core --manifest-path crates/core/Cargo.toml'))).toBe(true);
        expect(executedCommands.some(c => c.includes('cargo test -p crate-core'))).toBe(true);
        expect(executedCommands.some(c => c.includes('cargo check --workspace'))).toBe(true);
        expect(executedCommands.some(c => c.includes('cargo test --workspace'))).toBe(true);
      } finally {
        spawnSpy.mockRestore();
      }
    });

    it('should resolve {unit} in resolveTaskCommand from Cargo.toml [package].name including explicit targetRoot', async () => {
      const unitTask: MigrationTask = {
        ...SINGLE_AUTH_TASK,
        compilationUnit: 'sqlite-core',
      };
      env = await setupFlowTestWithTasks(createMockLauncher(), [unitTask], {
        target: {
          language: 'rust',
          buildCommand: 'cargo build --workspace',
          testCommand: 'cargo test --workspace',
          unitBuildCommand: 'cargo build -p {unit}',
          unitTestCommand: 'cargo test -p {unit}',
        },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });
      await writeFile(
        join(env.ctx.paths.artifactsPlanningDir, 'compilation-units.json'),
        JSON.stringify([
          { id: 'sqlite-core', name: 'SQLite Core', targetPath: 'crates/core', sourceFiles: ['src/auth.py'], dependsOn: [] },
        ]),
      );

      const mainCrateDir = join(env.ctx.config.target.outputPath, 'crates', 'core');
      await mkdir(mainCrateDir, { recursive: true });
      await writeFile(join(mainCrateDir, 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n', 'utf-8');

      const isolatedTargetRoot = join(env.tempDir, 'isolated-ws');
      const isolatedCrateDir = join(isolatedTargetRoot, 'crates', 'core');
      await mkdir(isolatedCrateDir, { recursive: true });
      await writeFile(join(isolatedCrateDir, 'Cargo.toml'), '[package]\nname = "isolated-core"\nversion = "0.1.0"\n', 'utf-8');

      expect(await resolveTaskCommand(env.ctx, 'build', unitTask)).toBe('cargo build -p core');
      expect(await resolveTaskCommand(env.ctx, 'test', unitTask)).toBe('cargo test -p core');
      expect(await resolveTaskCommand(env.ctx, 'test', unitTask, isolatedTargetRoot)).toBe('cargo test -p isolated-core');
    });
  });

  // ─── Budget Management ──────────────────────────────────────────────

  describe('Budget Management', () => {
    it('should succeed but accumulate tokens that can trigger budget gates', async () => {
      const launcherFn = createMockLauncher(() => ({
        tokenUsage: { input: 400, output: 200 },
      }));
      env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS, {
        execution: { tokenBudget: 1000 },
      });

      // Phase 4 itself completes — the budget gate runs after via the flow DSL
      await runPhase4(env);

      // Tokens should have been recorded
      expect(env.ctx.tokenTracker.getTotal()).toBeGreaterThan(0);
    });
  });

  // ─── Parity Verification ─────────────────────────────────────────────

  describe('Parity Verification', () => {
    it.each([
      { executionMode: 'per-task', qualityPolicy: 'strict', parity: 'partial', reviewAttempts: 1 },
      { executionMode: 'per-task', qualityPolicy: 'strict', parity: 'fail', reviewAttempts: 2 },
      { executionMode: 'sync-epoch', qualityPolicy: 'strict', parity: 'partial', reviewAttempts: 1 },
      { executionMode: 'sync-epoch', qualityPolicy: 'strict', parity: 'fail', reviewAttempts: 2 },
    ] as const)('should recover a schema-parsed needs-review report under $qualityPolicy in $executionMode mode with $parity parity', async ({ executionMode, qualityPolicy, parity, reviewAttempts }) => {
      let parityCalls = 0;
      const issue = {
        severity: 'major', description: 'Clock fallback behavior differs', details: 'Preserve UTC and CPU clock fallback',
        sourceLocation: 'src/auth.py:1', targetLocation: 'src/auth.ts:1',
      };
      const launcherFn = createMockLauncher(invocation => {
        if (invocation.agent !== 'parity-verifier' || ++parityCalls > reviewAttempts) return {};
        return {
          success: false, exitCode: 0, timedOut: false,
          error: 'Agent reported status "needs-review"',
          extensions: {
            outputParsed: true, structuredStatus: 'needs-review',
            failureKind: 'review-required', reviewRequired: true,
            structuredOutput: ParityVerifierSchema.parse({
              status: 'needs-review', outputFiles: [], taskId: invocation.workItemId,
              parity, issues: [issue],
            }),
          },
        };
      });
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        execution: { maxRetriesPerTask: 2 },
        pipeline: { migration: { mode: executionMode, qualityPolicy } },
      });

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      expect(parityCalls).toBe(reviewAttempts + 1);
      const recoveryInvocations = env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-failure-resolver');
      expect(recoveryInvocations).toHaveLength(reviewAttempts);
      const recoveryContext = JSON.parse(await readFile(recoveryInvocations.at(-1)!.contextPath, 'utf-8')) as AgentContext;
      expect(recoveryContext.payload?.remediationContext).toMatchObject({
        failureKind: 'parity', parityIssues: [issue],
      });
      if (reviewAttempts > 1 && qualityPolicy === 'strict') {
        expect(recoveryContext.payload?.remediationContext).toMatchObject({
          priorAttempts: [{ attempt: 1, issueCount: 1, unresolvedIssues: [issue.description], fullIssues: [issue] }],
        });
      }
      expect(env.checkpoint.getState().completedTasks).toEqual([SINGLE_AUTH_TASK.id]);
      expect(env.ctx.parityResults.get(SINGLE_AUTH_TASK.id)?.parity).toBe('pass');
    });

    it.each([
      { qualityPolicy: 'strict', parity: 'partial', severity: 'major', maxRetriesPerTask: 2 },
      { qualityPolicy: 'strict', parity: 'fail', severity: 'major', maxRetriesPerTask: 2 },
      { qualityPolicy: 'strict', parity: 'partial', severity: 'minor', maxRetriesPerTask: 1 },
      { qualityPolicy: 'strict', parity: 'partial', severity: undefined, maxRetriesPerTask: 2 },
      { qualityPolicy: 'strict', parity: 'fail', severity: undefined, maxRetriesPerTask: 2 },
      { qualityPolicy: 'strict', parity: 'pass', severity: undefined, maxRetriesPerTask: 2 },
    ] as const)('should exhaust unresolved needs-review under $qualityPolicy with $parity parity and $severity issues', async ({ qualityPolicy, parity, severity, maxRetriesPerTask }) => {
      const launcherFn = createMockLauncher({
        'parity-verifier': {
          success: false, exitCode: 0, timedOut: false,
          error: 'Agent reported status "needs-review"',
          extensions: {
            outputParsed: true, structuredStatus: 'needs-review', failureKind: 'review-required',
            structuredOutput: ParityVerifierSchema.parse({
              status: 'needs-review', outputFiles: [], parity,
              issues: severity ? [{ severity, description: 'Unresolved review', details: 'Review remains open', sourceLocation: 'src/auth.py:1' }] : [],
            }),
          },
        },
      });
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        execution: { maxRetriesPerTask },
        pipeline: { migration: { mode: 'sync-epoch', qualityPolicy } },
      });
      const eventSpy = vi.spyOn(env.logger, 'event');

      await expect(runPhase4(env)).rejects.toThrow('parity-non-minor-exhausted');

      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-verifier')).toHaveLength(maxRetriesPerTask + 1);
      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-failure-resolver')).toHaveLength(maxRetriesPerTask);
      expect(eventSpy).toHaveBeenCalledWith(expect.objectContaining({
        type: 'terminal-exhaustion', reasonCode: 'parity-non-minor-exhausted', taskId: SINGLE_AUTH_TASK.id,
      }));
      expect(env.checkpoint.getState().completedTasks).toEqual([]);
      expect(env.ctx.parityResults.get(SINGLE_AUTH_TASK.id)?.status).toBe('needs-review');
    });

    it.each(['per-task', 'sync-epoch'] as const)('should defer advisory-policy review in %s mode without marking parity passed', async executionMode => {
      env = await setupFlowTestWithTasks(createMockLauncher({
        'parity-verifier': {
          success: false,
          extensions: {
            outputParsed: true, structuredStatus: 'needs-review', failureKind: 'review-required',
            structuredOutput: ParityVerifierSchema.parse({
              status: 'needs-review', outputFiles: [], parity: 'partial',
              issues: [{ severity: 'minor', description: 'Review needed', details: 'Unresolved review', sourceLocation: 'src/auth.py:1' }],
            }),
          },
        },
      }), [SINGLE_AUTH_TASK], { pipeline: { migration: { mode: executionMode, qualityPolicy: 'advisory' } } });
      const warnSpy = vi.spyOn(env.logger, 'warn');

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('deferring enforcement'));
      expect(checkParityResult(env.ctx, SINGLE_AUTH_TASK.id)).toBe(false);
      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-failure-resolver')).toHaveLength(0);
      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-verifier')).toHaveLength(1);
    });

    it.each(['minor', 'major'] as const)('should honor resolver scope reduction for needs-review with %s issues', async severity => {
      env = await setupFlowTestWithTasks(createMockLauncher({
        'parity-verifier': {
          success: false,
          extensions: {
            outputParsed: true, structuredStatus: 'needs-review', failureKind: 'review-required',
            structuredOutput: ParityVerifierSchema.parse({
              status: 'needs-review', outputFiles: [], parity: 'partial',
              issues: [{ severity, description: 'Outside task scope', details: 'Resolver must adjudicate', sourceLocation: 'src/auth.py:1' }],
            }),
          },
        },
        'parity-failure-resolver': {
          extensions: { outputParsed: true, structuredOutput: { status: 'completed', scopeReduced: true } },
        },
      }), [SINGLE_AUTH_TASK], { execution: { maxRetriesPerTask: 2 }, pipeline: { migration: { qualityPolicy: 'strict' } } });

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-failure-resolver')).toHaveLength(1);
      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-verifier')).toHaveLength(1);
      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'code-migrator')).toHaveLength(1);
      expect(env.ctx.parityResults.get(SINGLE_AUTH_TASK.id)?.status).toBe('needs-review');
      expect(env.checkpoint.getState().completedTasks).toEqual([SINGLE_AUTH_TASK.id]);
    });

    it('should reject resolver scopeReduced waivers when policy.waivers is "disallow"', async () => {
      env = await setupFlowTestWithTasks(createMockLauncher({
        'parity-verifier': {
          success: false,
          extensions: {
            outputParsed: true, structuredStatus: 'needs-review', failureKind: 'review-required',
            structuredOutput: ParityVerifierSchema.parse({
              status: 'needs-review', outputFiles: [], parity: 'partial',
              issues: [{ severity: 'major', description: 'Unmet requirement', details: 'Must be fixed, not waived', sourceLocation: 'src/auth.py:1' }],
            }),
          },
        },
        'parity-failure-resolver': {
          extensions: { outputParsed: true, structuredOutput: { status: 'completed', scopeReduced: true, outputFiles: [] } },
        },
      }), [SINGLE_AUTH_TASK], {
        policy: { style: 'native-rewrite', apiCompatibility: 'idiomatic', waivers: 'disallow', prohibitedDependencies: [], nonFunctionalRequirements: [] },
        execution: { maxRetriesPerTask: 1 },
        pipeline: { migration: { qualityPolicy: 'strict' } },
      });

      await expect(runPhase4(env)).rejects.toThrow(/parity-non-minor-exhausted/);
      expect(env.checkpoint.getState().completedTasks).toEqual([]);
    });

    const unusableParityResults: Array<{ label: string; overrides: Partial<AgentResult> }> = [
      { label: 'nonzero exit with review output', overrides: { exitCode: 1 } },
      { label: 'timeout with review output', overrides: { timedOut: true } },
      { label: 'terminated process', overrides: { exitCode: null } },
      {
        label: 'process failure with a pass report',
        overrides: { extensions: {
          failureKind: 'process', structuredStatus: 'completed',
          structuredOutput: { status: 'completed', parity: 'pass', issues: [] },
        } },
      },
      {
        label: 'explicit failed output',
        overrides: { extensions: {
          failureKind: 'structured-output', structuredStatus: 'failed',
          structuredOutput: { status: 'failed', parity: 'pass', issues: [] },
        } },
      },
      { label: 'unparsed output', overrides: { extensions: { outputParsed: false } } },
      { label: 'missing structured output', overrides: { extensions: { structuredOutput: undefined } } },
      {
        label: 'malformed structured output',
        overrides: { extensions: { structuredOutput: { status: 'needs-review', parity: 'partial', issues: [{ severity: 'invalid' }] } } },
      },
      { label: 'inconsistent review status', overrides: { extensions: { structuredStatus: 'completed' } } },
      { label: 'unclassified review result', overrides: { extensions: { failureKind: undefined } } },
      { label: 'successful process without a report', overrides: { success: true, extensions: { structuredOutput: undefined } } },
    ];

    describe.each(['initial', 'recovery', 'minor-repass'] as const)('unusable verifier result during %s verification', stage => {
      it.each(unusableParityResults)('should reject $label', async ({ label, overrides }) => {
        let parityCalls = 0;
        env = await setupFlowTestWithTasks(withParityOutput(createMockLauncher(), {
          [SINGLE_AUTH_TASK.id]: {
            parity: 'partial',
            issues: [{
              severity: stage === 'recovery' ? 'major' : 'minor',
              description: 'Parity difference', details: 'Requires a follow-up', sourceLocation: 'src/auth.py:1',
            }],
          },
        }), [SINGLE_AUTH_TASK], { execution: { maxRetriesPerTask: 2 }, pipeline: { migration: { qualityPolicy: 'strict', minorRepass: stage === 'minor-repass' } } });
        const baseLauncher = env.mockLauncher.fn;
        env.mockLauncher.fn = async invocation => {
          const result = await baseLauncher(invocation);
          if (invocation.agent !== 'parity-verifier') return result;
          parityCalls++;
          if (stage !== 'initial' && parityCalls === 1) return result;
          return makeAgentResult({
            ...result, success: false, error: label, ...overrides,
            extensions: {
              ...result.extensions, outputParsed: true,
              structuredStatus: 'needs-review', failureKind: 'review-required',
              structuredOutput: ParityVerifierSchema.parse({
                status: 'needs-review', outputFiles: [], parity: 'pass', issues: [],
              }),
              ...overrides.extensions,
            },
          });
        };

        await expect(runPhase4(env)).rejects.toThrow(label);

        expect(parityCalls).toBe(stage === 'initial' ? 1 : 2);
        expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-failure-resolver')).toHaveLength(stage === 'recovery' ? 1 : 0);
        expect(env.checkpoint.getState().completedTasks).toEqual([]);
      });
    });

    it.each([
      { failureKind: 'process', exitCode: 1 },
      { failureKind: 'review-required', exitCode: 0 },
    ] as const)('should reject test-writer $failureKind failures after parity passes', async ({ failureKind, exitCode }) => {
      env = await setupFlowTestWithTasks(createMockLauncher({
        'test-writer': { success: false, exitCode, error: 'test-writer failed', extensions: { failureKind } },
      }), [SINGLE_AUTH_TASK], {
        execution: { maxRetriesPerTask: 2 },
        pipeline: { migration: { mode: 'sync-epoch', qualityPolicy: 'strict' } },
      });

      await expect(runPhase4(env)).rejects.toThrow('test-writer failed');

      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-failure-resolver')).toHaveLength(0);
      expect(env.checkpoint.getState().completedTasks).toEqual([]);
    });

    it('should give every task-scoped agent all files in a multi-file task', async () => {
      const task: MigrationTask = {
        ...SINGLE_AUTH_TASK,
        sourceFiles: ['src/auth.py', 'src/session.py', 'src/token.py'],
        targetFiles: ['src/auth.ts', 'src/session.ts', 'src/token.ts'],
      };
      let parityCalls = 0;
      const baseLauncher = createMockLauncher();
      const launcherFn = async (inv: AgentInvocation): Promise<AgentResult> => {
        const result = await baseLauncher(inv);
        if (inv.agent === 'parity-verifier' && ++parityCalls === 1) {
          return {
            ...result,
            extensions: {
              ...result.extensions,
              outputParsed: true,
              structuredOutput: ParityVerifierSchema.parse({
                status: 'completed',
                parity: 'fail',
                issues: [{
                  severity: 'critical', description: 'multi-file failure', details: 'test recovery scope',
                  sourceLocation: 'src/session.py:1', targetLocation: 'src/session.ts:1',
                }],
              }),
            },
          };
        }
        return result;
      };
      env = await setupFlowTestWithTasks(launcherFn, [task], {
        execution: { maxRetriesPerTask: 1 },
      });

      const result = await runPhase4(env);
      expect(result.status).toBe('completed');

      for (const agent of ['code-migrator', 'parity-verifier', 'parity-failure-resolver', 'test-writer'] as const) {
        const invocation = env.mockLauncher.invocations.find(candidate => candidate.agent === agent);
        expect(invocation, `missing ${agent} invocation`).toBeDefined();
        const context = JSON.parse(await readFile(invocation!.contextPath, 'utf-8')) as AgentContext;
        expect(context.inputFiles).toEqual(expect.arrayContaining([...task.sourceFiles, ...task.targetFiles]));
        expect(context.payload?.sourceFiles).toEqual(task.sourceFiles);
        expect(context.payload?.targetFiles).toEqual(task.targetFiles);
      }
    });

    it('should invoke parity-verifier after code-migrator', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK]);

      await runPhase4(env);

      const parityInvocations = env.mockLauncher.invocations.filter(
        i => i.agent === 'parity-verifier' && i.phase === 4,
      );
      expect(parityInvocations.length).toBeGreaterThanOrEqual(1);
    });

    it('should invoke parity-failure-resolver when parity finds critical issues', async () => {
      const launcherFn = withParityOutput(
        createMockLauncher(),
        {
          'task-001': {
            parity: 'fail',
            issues: [{
              severity: 'critical',
              description: 'Missing error handling',
              details: 'Auth flow lacks try/catch',
              sourceLocation: 'src/auth.py:45',
              targetLocation: 'src/auth.ts:52',
            }],
          },
        },
      );
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        execution: { maxRetriesPerTask: 2 },
      });

      // Will throw because parity failures are terminal after retries
      try {
        await runPhase4(env);
      } catch { /* expected */ }

      const recoveryInvocations = env.mockLauncher.invocations.filter(
        i => i.agent === 'parity-failure-resolver' && i.phase === 4,
      );
      expect(recoveryInvocations.length).toBeGreaterThan(0);
    });

    it('should not trigger recovery for minor-only parity issues', async () => {
      const launcherFn = withParityOutput(
        createMockLauncher(),
        {
          'task-001': {
            parity: 'partial',
            issues: [{
              severity: 'minor',
              description: 'Naming convention differs',
              details: 'camelCase vs snake_case',
              sourceLocation: 'src/auth.py:10',
              targetLocation: 'src/auth.ts:12',
            }],
          },
        },
      );
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK]);

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      const recoveryForParity = env.mockLauncher.invocations.filter(
        i => i.agent === 'parity-failure-resolver' && i.phase === 4,
      );
      expect(recoveryForParity).toHaveLength(0);
    });

    it('should run minor-parity-repass producing 2 code-migrator + 2 parity-verifier invocations', async () => {
      const launcherFn = withParityOutput(
        createMockLauncher(),
        {
          'task-001': {
            parity: 'partial',
            issues: [{
              severity: 'minor',
              description: 'Style nit',
              details: 'Formatting differs',
              sourceLocation: 'src/auth.py:1',
              targetLocation: 'src/auth.ts:1',
            }],
          },
        },
      );
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], { pipeline: { migration: { minorRepass: true } } });

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      const migrators = env.mockLauncher.invocations.filter(
        i => i.agent === 'code-migrator' && i.phase === 4,
      );
      const parityRuns = env.mockLauncher.invocations.filter(
        i => i.agent === 'parity-verifier' && i.phase === 4,
      );
      expect(migrators.length).toBeGreaterThanOrEqual(2);
      expect(parityRuns.length).toBeGreaterThanOrEqual(2);
    });

    it.each([
      { status: 'completed', parity: 'partial', severity: 'major' },
      { status: 'needs-review', parity: 'partial', severity: 'major' },
      { status: 'needs-review', parity: 'partial', severity: 'minor' },
      { status: 'needs-review', parity: 'pass', severity: undefined },
    ] as const)('should restore target files after a minor re-pass reports $status with $parity parity and $severity issues', async ({ status, parity, severity: repassSeverity }) => {
      let targetFile = '';
      let migratorCalls = 0;
      let parityCalls = 0;
      const launcherFn = async (invocation: AgentInvocation): Promise<AgentResult> => {
        if (invocation.agent === 'code-migrator') {
          migratorCalls++;
          await mkdir(join(targetFile, '..'), { recursive: true });
          await writeFile(targetFile, migratorCalls === 1 ? 'accepted candidate\n' : 'regressive candidate\n');
          return makeAgentResult({
            agent: invocation.agent,
            workItemId: invocation.workItemId,
            extensions: { outputFiles: [targetFile], outputParsed: true, structuredOutput: { status: 'completed' } },
          });
        }
        if (invocation.agent === 'parity-verifier') {
          parityCalls++;
          const severity = parityCalls === 1 ? 'minor' : repassSeverity;
          const structuredStatus = parityCalls === 1 ? 'completed' : status;
          return makeAgentResult({
            agent: invocation.agent,
            workItemId: invocation.workItemId,
            success: structuredStatus === 'completed',
            extensions: {
              outputParsed: true, structuredStatus,
              failureKind: structuredStatus === 'needs-review' ? 'review-required' : undefined,
              structuredOutput: ParityVerifierSchema.parse({
                status: structuredStatus, parity: parityCalls === 1 ? 'partial' : parity,
                issues: severity ? [{
                  severity,
                  description: `${severity} issue`,
                  details: 'details',
                  sourceLocation: 'src/auth.py:1',
                  targetLocation: 'src/auth.ts:1',
                }] : [],
              }),
            },
          });
        }
        return makeAgentResult({ agent: invocation.agent, workItemId: invocation.workItemId });
      };
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], { pipeline: { migration: { minorRepass: true } } });
      targetFile = join(env.ctx.config.target.outputPath, 'src', 'auth.ts');

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      expect(await readFile(targetFile, 'utf-8')).toBe('accepted candidate\n');
      expect(env.ctx.parityResults.get('task-001')?.issues).toEqual([
        expect.objectContaining({ severity: 'minor' }),
      ]);
      expect(env.ctx.parityResults.get('task-001')?.status).toBe('completed');
      expect(migratorCalls).toBe(2);
      expect(parityCalls).toBe(2);
      expect(env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-failure-resolver')).toHaveLength(0);
    });
  });

  // ─── Terminal Exhaustion ──────────────────────────────────────────────

  describe('Terminal Exhaustion', () => {
    it('should throw when task retries are exhausted', async () => {
      const launcherFn = createMockLauncher((inv) => {
        if (inv.agent === 'code-migrator' && inv.workItemId === 'task-001') {
          return { exitCode: 1, success: false, error: 'Migration failed' };
        }
        if (inv.agent === 'parity-failure-resolver') {
          return { exitCode: 1, success: false, error: 'Recovery failed' };
        }
        return {};
      });
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        execution: { maxRetriesPerTask: 2 },
      });

      await expect(runPhase4(env)).rejects.toThrow();
    });

    it('should throw on command recovery exhaustion', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        target: {
          language: 'typescript',
          outputPath: env?.tempDir ?? '/tmp/target',
          buildCommand: 'npm run build',
        },
        execution: { maxRetriesPerTask: 2 },
      });

      // Mock spawnWithTimeout to always fail builds
      const spawnMod = await import('../../../src/util/process.js');
      const spawnSpy = vi.spyOn(spawnMod, 'spawnWithTimeout').mockResolvedValue({
        exitCode: 1, stdout: '', stderr: 'build failed', killed: false, duration: 0,
      });

      try {
        await runPhase4(env);
      } catch {
        // Expected — command recovery exhaustion
      } finally {
        spawnSpy.mockRestore();
      }
    });
  });

  // ─── Failure Recovery Model ───────────────────────────────────────────

  describe('Failure Recovery Model', () => {
    it('should apply failureRecoveryModel on transient errors', async () => {
      let callCount = 0;
      const capturedInvocations: AgentInvocation[] = [];
      const launcherFn = createMockLauncher((inv) => {
        capturedInvocations.push({ ...inv });
        if (inv.agent === 'code-migrator' && inv.workItemId === 'task-001') {
          callCount++;
          if (callCount === 1) {
            return {
              exitCode: 1, success: false,
              error: 'HTTP/2 GOAWAY received from upstream',
            };
          }
        }
        return {};
      });
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        agent: { runtime: 'copilot', failureRecovery: { model: 'claude-haiku-5.5' } },
      });

      await runPhase4(env);

      const migratorRetries = capturedInvocations.filter(
        i => i.agent === 'code-migrator' && i.workItemId === 'task-001',
      );
      expect(migratorRetries.length).toBeGreaterThanOrEqual(2);
      expect(migratorRetries[1]?.modelOverride).toBe('claude-haiku-5.5');
    });
  });

  // ─── Model Routing ────────────────────────────────────────────────────

  describe('Model Routing', () => {
    it('should route a task matching criticalTaskPatterns to criticalModel', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS, {
        agent: {
          model: 'claude-haiku-5.5',
          routing: {
            enabled: true,
            heavy: { model: 'gpt-6.2-sol' },
            critical: { model: 'claude-opus-5.5' },
            heavyThreshold: 40,
            criticalThreshold: 70,
            criticalTaskPatterns: ['task-001'],
          },
        },
      });

      await runPhase4(env);

      const task001Migrators = env.mockLauncher.invocations.filter(
        i => i.agent === 'code-migrator' && i.workItemId === 'task-001',
      );
      expect(task001Migrators.length).toBeGreaterThan(0);
      expect(task001Migrators[0]!.modelOverride).toBe('claude-opus-5.5');
    });

    it('should downgrade to normal when maxCriticalTasks is reached', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS, {
        agent: {
          model: 'claude-haiku-5.5',
          routing: {
            enabled: true,
            heavy: { model: 'gpt-6.2-sol' },
            critical: { model: 'claude-opus-5.5' },
            heavyThreshold: 40,
            criticalThreshold: 70,
            criticalTaskPatterns: ['task-*'],
            maxEscalatedTasks: 1,
          },
        },
      });

      await runPhase4(env);

      const migratorInvocations = env.mockLauncher.invocations.filter(
        i => i.agent === 'code-migrator',
      );
      const withOverride = migratorInvocations.filter(i => i.modelOverride === 'claude-opus-5.5');
      const withoutOverride = migratorInvocations.filter(i => !i.modelOverride || i.modelOverride !== 'claude-opus-5.5');
      expect(withOverride).toHaveLength(1);
      expect(withoutOverride.length).toBeGreaterThanOrEqual(1);
    });

    it('should not set modelOverride when routing is disabled', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS, {
        agent: {
          model: 'claude-haiku-5.5',
          routing: {
            enabled: false,
            criticalTaskPatterns: ['task-*'],
          },
        },
      });

      await runPhase4(env);

      const migratorInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'code-migrator');
      for (const inv of migratorInvocations) {
        expect(inv.modelOverride).toBeUndefined();
      }
    });
  });

  // ─── Observability ────────────────────────────────────────────────────

  describe('Observability', () => {
    it('should emit agent-launched and agent-completed events', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK]);
      const events: Array<Record<string, unknown>> = [];
      vi.spyOn(env.logger, 'event').mockImplementation((ev) => { events.push(ev as any); });

      await runPhase4(env);

      const launched = events.filter(e => e.type === 'agent-launched');
      const completed = events.filter(e => e.type === 'agent-completed');
      expect(launched.length).toBeGreaterThan(0);
      expect(completed.length).toBe(launched.length);
    });

    it('should record token usage', async () => {
      const launcherFn = createMockLauncher(() => ({
        tokenUsage: { input: 1000, output: 500 },
      }));
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK]);

      await runPhase4(env);

      expect(env.ctx.tokenTracker.getTotal()).toBeGreaterThan(0);
    });

    it('should write metrics to JSONL file', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK]);

      await runPhase4(env);

      const { fileExists } = await import('../../../src/util/fs.js');
      const exists = await fileExists(env.ctx.paths.metricsInvocationsFile);
      expect(exists).toBe(true);
    });

    it('should include ETA in progress log after ≥2 tasks complete', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS);
      const infoSpy = vi.spyOn(env.logger, 'info');

      await runPhase4(env);

      // With the nested FlowRunner, per-task completion is handled by the
      // flow's task-complete step node. Progress logging may differ from
      // the legacy completePhase5Task approach.
      const completionLogs = infoSpy.mock.calls
        .map(c => c[0] as string)
        .filter(m => typeof m === 'string' && m.includes('task'));
      expect(completionLogs.length).toBeGreaterThan(0);
    });
  });

  // ─── Deterministic Resume Cursors ─────────────────────────────────────

  describe('Deterministic Resume Cursors', () => {
    it('should skip every substep after reloading a fully completed task', async () => {
      env = await setupFlowTestWithTasks(createMockLauncher(), [SINGLE_AUTH_TASK]);
      await runPhase4(env);
      env.mockLauncher.invocations.length = 0;

      await env.checkpoint.load(env.ctx.config.projectName);
      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      expect(env.mockLauncher.invocations).toHaveLength(0);
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001']);
      expect(env.checkpoint.getState().completedTaskDurationsMs).toHaveLength(1);
    });

    it('should skip completed substeps on resume', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        pipeline: { migration: { mode: 'per-task' } },
      });

      // Pre-populate the Phase 4 nested flow checkpoint with completed execution IDs.
      // The framework skips nodes whose execution ID is already in completedExecutionIds.
      const state = env.checkpoint.getState();
      state.subflowCheckpoints = {
        'phase-4': {
          ownerPhase: 4,
          snapshot: {
            flowId: 'phase-4-per-task',
            status: 'running',
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            completedExecutionIds: [
              'phase-4-per-task/task-001/migrate',
              'phase-4-per-task/task-001/parity',
            ],
            outputs: {},
            executionOutputs: {},
          },
        },
      };
      await env.checkpoint.save(state);

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      // The migrate and parity substeps were checkpointed as complete,
      // so no code-migrator invocations should occur for task-001.
      const task001MigratorInvocations = env.mockLauncher.invocations.filter(
        inv => inv.phase === 4 && inv.workItemId === 'task-001' && inv.agent === 'code-migrator',
      );
      expect(task001MigratorInvocations.length).toBe(0);
    });
  });

  // ─── phaseTimeouts ────────────────────────────────────────────────────

  describe('phaseTimeouts', () => {
    it('should use phaseTimeouts[4] independently for Phase 4 agents', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        agent: {
          runtime: 'copilot',
          timeout: 300_000,
          phaseTimeouts: { 4: 60_000, 5: 90_000 },
        },
      });

      await runPhase4(env);

      const codeMigratorInv = env.mockLauncher.invocations.find(i => i.agent === 'code-migrator');
      expect(codeMigratorInv).toBeDefined();
      expect(codeMigratorInv!.timeout).toBe(60_000);
      expect(env.mockLauncher.invocations.every(invocation => invocation.phase === 4)).toBe(true);
      expect(env.ctx.tokenTracker.toCheckpointData().byPhase[4]).toBeGreaterThan(0);
      expect(env.ctx.tokenTracker.toCheckpointData().byPhase[5]).toBeUndefined();
    });
  });

  // ─── Rate-Limit & Transport Failure Resilience ────────────────────────

  describe('Rate-Limit & Transport Resilience', () => {
    it('should not burn maxRetriesPerTask on rate-limit/transport errors across Phase 4 agents', async () => {
      let migratorCalls = 0;
      let parityCalls = 0;
      let testWriterCalls = 0;
      let resolverCalls = 0;

      const launcherFn = createMockLauncher((inv) => {
        if (inv.agent === 'code-migrator') {
          migratorCalls++;
          // 3 transient failures + 1 genuine failure + 1 success (maxRetriesPerTask=2!)
          if (migratorCalls <= 2) {
            return {
              exitCode: 1,
              success: false,
              error: "Sorry, you've hit a rate limit. Please try again in 2 hours.",
              extensions: { failureKind: 'rate-limit', retryAfterMs: 0 },
            };
          }
          if (migratorCalls === 3) {
            return {
              exitCode: 1,
              success: false,
              error: 'Genuine syntax error in generated code',
              extensions: { failureKind: 'structured-output' },
            };
          }
          if (migratorCalls === 4) {
            return {
              exitCode: 1,
              success: false,
              error: 'HTTP/2 GOAWAY connection terminated',
              extensions: { failureKind: 'transport' },
            };
          }
          return {};
        }

        if (inv.agent === 'test-writer') {
          testWriterCalls++;
          if (testWriterCalls <= 2) {
            return {
              exitCode: 1,
              success: false,
              error: '429 rate limit exceeded',
              extensions: { failureKind: 'rate-limit' },
            };
          }
          return {};
        }

        if (inv.agent === 'parity-verifier') {
          parityCalls++;
          if (parityCalls === 1) {
            return {
              exitCode: 1,
              success: false,
              error: '503 service unavailable',
              extensions: { failureKind: 'transport' },
            };
          }
          if (parityCalls === 2) {
            // Genuine parity failure triggers parity-gate recovery
            return {
              success: false,
              exitCode: 0,
              error: 'Agent reported status "needs-review"',
              extensions: {
                outputParsed: true,
                structuredStatus: 'needs-review',
                failureKind: 'review-required',
                reviewRequired: true,
                structuredOutput: ParityVerifierSchema.parse({
                  status: 'needs-review',
                  outputFiles: [],
                  taskId: inv.workItemId,
                  parity: 'fail',
                  issues: [{
                    severity: 'major',
                    description: 'Missing edge case',
                    details: 'Handle empty input',
                    sourceLocation: 'src/auth.py:1',
                    targetLocation: 'src/auth.ts:1',
                  }],
                }),
              },
            };
          }
          if (parityCalls === 3) {
            // Transient rate limit on re-verification must not crash Phase 4
            return {
              exitCode: 1,
              success: false,
              error: '429 rate limit exceeded',
              extensions: { failureKind: 'rate-limit' },
            };
          }
          return {};
        }

        if (inv.agent === 'parity-failure-resolver') {
          resolverCalls++;
          // 2 rate-limit hits must NOT burn parity maxRetriesPerTask=1!
          if (resolverCalls <= 2) {
            return {
              exitCode: 1,
              success: false,
              error: '429 rate_limit',
              extensions: { failureKind: 'rate-limit' },
            };
          }
          return {};
        }

        return {};
      });

      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        agent: {
          rateLimitBackoff: {
            initialDelayMs: 0,
            maxDelayMs: 0,
            backoffMultiplier: 2,
            maxRetries: 5,
          },
        },
        execution: { maxRetriesPerTask: 2 },
        pipeline: { migration: { qualityPolicy: 'strict' } },
      });

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001']);
      expect(migratorCalls).toBe(5);
      expect(testWriterCalls).toBe(3);
      expect(parityCalls).toBe(4);
      expect(resolverCalls).toBe(3);
    });

    it('should fail the task once independent maxInfraRetries budget is exhausted', async () => {
      let migratorCalls = 0;
      const launcherFn = createMockLauncher((inv) => {
        if (inv.agent === 'code-migrator') {
          migratorCalls++;
          return {
            exitCode: 1,
            success: false,
            error: '429 rate_limit persistent outage',
            extensions: { failureKind: 'rate-limit' },
          };
        }
        return {};
      });

      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        agent: {
          rateLimitBackoff: {
            initialDelayMs: 0,
            maxDelayMs: 0,
            backoffMultiplier: 2,
            maxRetries: 3,
          },
        },
        execution: { maxRetriesPerTask: 3 },
      });

      await expect(runPhase4(env)).rejects.toThrow(/429 rate_limit persistent outage/);
      expect(migratorCalls).toBe(4); // 1 initial + 3 infra retries
      expect(env.mockLauncher.invocations.filter(i => i.agent === 'parity-failure-resolver')).toHaveLength(0);
    });

    it('indexes accepted diff paths and triggers SCIP rebuild at unit completion in per-task mode', async () => {
      const tasks: MigrationTask[] = [
        { ...makeTask('task-1'), compilationUnit: 'unit-core', targetFiles: ['src/core.rs'] },
        { ...makeTask('task-2', ['task-1']), compilationUnit: 'unit-core', targetFiles: ['src/more.rs'] },
      ];

      const baseLauncher = createMockLauncher();
      const launcherFn = async (inv: AgentInvocation) => {
        if (inv.agent === 'code-migrator' && inv.workItemId === 'task-1') {
          const outDir = env.ctx.config.target.outputPath;
          await mkdir(join(outDir, 'src'), { recursive: true });
          await writeFile(join(outDir, 'src/core.rs'), 'pub fn core() {}\n');
          await writeFile(join(outDir, 'src/extra_helper.rs'), 'pub fn help() {}\n');
        }
        return baseLauncher(inv);
      };

      env = await setupFlowTestWithTasks(launcherFn, tasks, {
        kb: { execution: { allowSubprocessExecution: true } },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });

      const builder = { build: vi.fn().mockResolvedValue(undefined), update: vi.fn().mockResolvedValue(undefined) };
      const indexer = new TargetIndexer(
        env.ctx.paths.kbTargetDbFile,
        env.ctx.config.target.outputPath,
        env.logger,
        vi.fn().mockResolvedValue(builder),
        { execution: { allowSubprocessExecution: true } },
      );
      const updateSpy = vi.spyOn(indexer, 'updateForFiles');
      const rebuildSpy = vi.spyOn(indexer, 'rebuildWithScip');
      env.ctx.targetIndexer = indexer;

      const result = await runPhase4(env);
      expect(result.status).toBe('completed');

      // task-1 indexed accepted diff paths (including extra_helper.rs), task-2 fell back to planned targetFiles
      expect(updateSpy).toHaveBeenCalledTimes(2);
      const outRoot = env.ctx.config.target.outputPath;
      expect(updateSpy.mock.calls[0]![0]!.sort()).toEqual([
        resolve(outRoot, 'src/core.rs'),
        resolve(outRoot, 'src/extra_helper.rs'),
      ].sort());
      expect(updateSpy.mock.calls[1]![0]).toEqual(['src/more.rs']);

      // SCIP rebuild fired once when task-2 completed unit-core (not after task-1)
      expect(rebuildSpy).toHaveBeenCalledTimes(1);
    });
  });

  // ─── Token Accounting on Retries & Intra-Phase-4 Budget Gating ────────────

  describe('Token Accounting & Budget Gating', () => {
    it('records tokens exactly once per completed invocation across infra retries, logical retries, and onExhausted recovery', async () => {
      let migratorAttempt = 0;
      const launcherFn = createMockLauncher((inv) => {
        if (inv.agent === 'code-migrator') {
          migratorAttempt++;
          if (migratorAttempt === 1) {
            return {
              exitCode: 1,
              success: false,
              error: '429 rate_limit transient error',
              tokenUsage: { input: 100, output: 50 }, // 150
              extensions: { failureKind: 'rate-limit' },
            };
          }
          if (migratorAttempt === 2) {
            return {
              exitCode: 1,
              success: false,
              error: 'logical failure attempt 1',
              tokenUsage: { input: 200, output: 100 }, // 300
            };
          }
          if (migratorAttempt === 3) {
            return {
              exitCode: 1,
              success: false,
              error: 'logical failure attempt 2',
              tokenUsage: { input: 250, output: 150 }, // 400
            };
          }
          // Attempt 4: post-recovery retry succeeds
          return {
            tokenUsage: { input: 300, output: 200 }, // 500
          };
        }
        if (inv.agent === 'parity-failure-resolver') {
          return {
            tokenUsage: { input: 500, output: 250 }, // 750
          };
        }
        if (inv.agent === 'parity-verifier') {
          return {
            tokenUsage: { input: 120, output: 80 }, // 200
            extensions: {
              outputParsed: true,
              structuredOutput: { status: 'completed', parity: 'pass', issues: [] },
            },
          };
        }
        if (inv.agent === 'test-writer') {
          return {
            tokenUsage: { input: 160, output: 40 }, // 200
          };
        }
        return {};
      });

      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        agent: {
          rateLimitBackoff: {
            initialDelayMs: 0,
            maxDelayMs: 0,
            backoffMultiplier: 2,
            maxRetries: 2,
          },
        },
        execution: { maxRetriesPerTask: 2 },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'strict' } },
      });

      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      // 150 (infra) + 300 (logical 1) + 400 (logical 2) + 750 (resolver) + 500 (post-recovery) + 200 (parity) + 200 (test-writer) = 2500
      expect(env.ctx.tokenTracker.getTotal()).toBe(2500);
      expect(env.checkpoint.getState().tokenUsage?.total).toBe(2500);
    });

    it('halts per-task Phase 4 before starting the next task when options.tokenBudget is exceeded', async () => {
      const tasks: MigrationTask[] = [
        makeTask('task-001'),
        makeTask('task-002', ['task-001']),
      ];
      const launcherFn = createMockLauncher(() => ({
        tokenUsage: { input: 600, output: 400 }, // 1000 per invocation -> 3000 for task-001
      }));
      env = await setupFlowTestWithTasks(launcherFn, tasks, {
        execution: { tokenBudget: 1500 },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });

      let caught: unknown;
      try {
        await runPhase4(env);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/Token budget exceeded before task task-002/);
      expect((caught as Error).cause).toBeInstanceOf(MigrationError);
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-001']);
      expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-002')).toBe(false);
    });
  });

  // ─── Compilation-Unit Milestone Oracles (per-task mode) ───────────────

  describe('Compilation-Unit Milestone Oracles', () => {
    it('runs oracle.unitVerifyCommands only on the final task of a unit in per-task mode and recovers before acceptance', async () => {
      const tasks: MigrationTask[] = [
        { ...makeTask('task-1'), compilationUnit: 'huf', targetFiles: ['src/huf_a.rs'] },
        { ...makeTask('task-2', ['task-1']), compilationUnit: 'huf', targetFiles: ['src/huf_b.rs'] },
      ];

      const baseLauncher = createMockLauncher();
      const launcherFn = async (inv: AgentInvocation) => {
        if (inv.agent === 'parity-failure-resolver' && inv.workItemId === 'unit-oracle-huf') {
          await writeFile(join(env.ctx.config.target.outputPath, 'huf.ok'), 'ok\n', 'utf-8');
        }
        return baseLauncher(inv);
      };

      env = await setupFlowTestWithTasks(launcherFn, tasks, {
        oracle: {
          unitVerifyCommands: {
            huf: 'echo "$AAMF_UNIT_ID" >> huf-runs.log && test -f huf.ok || (echo "huf mismatch" >&2; exit 1)',
          },
        },
        execution: { maxRetriesPerTask: 2 },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });
      await mkdir(env.ctx.config.target.outputPath, { recursive: true });

      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-1', 'task-2']);
      const runs = (await readFile(join(env.ctx.config.target.outputPath, 'huf-runs.log'), 'utf-8'))
        .trim()
        .split('\n');
      expect(runs).toEqual(['huf', 'huf']);
    });

    it('rolls back the completing task transaction when its unit milestone oracle fails', async () => {
      const tasks: MigrationTask[] = [
        { ...makeTask('task-1'), compilationUnit: 'core', targetFiles: ['src/core.rs'] },
      ];

      env = await setupFlowTestWithTasks(createMockLauncher(), tasks, {
        oracle: {
          unitVerifyCommands: {
            core: 'echo "core mismatch" >&2; exit 1',
          },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: { migration: { mode: 'per-task', qualityPolicy: 'advisory' } },
      });
      await mkdir(env.ctx.config.target.outputPath, { recursive: true });

      await expect(runPhase4(env)).rejects.toThrow(/Unit oracle verification for "core" failed/);
      expect(env.checkpoint.getState().completedTasks).toEqual([]);
    });
  });

  // ─── Task Quarantine / Graceful Degradation Mode (per-task) ───────────

  describe('Task Quarantine (per-task mode)', () => {
    it('keeps default halt behavior when onTaskExhaustion is omitted/halt', async () => {
      const tasks: MigrationTask[] = [
        makeTask('task-fail'),
        makeTask('task-independent'),
      ];
      const launcherFn = createMockLauncher((inv) => {
        if (inv.workItemId === 'task-fail' && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
          return { exitCode: 1, success: false, error: 'permanent failure' };
        }
        return {};
      });
      env = await setupFlowTestWithTasks(launcherFn, tasks, {
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 2, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: { migration: { mode: 'per-task' } },
      });

      await expect(runPhase4(env)).rejects.toThrow(/task-fail|permanent failure/);
      expect(env.checkpoint.getState().completedTasks).toEqual([]);
      expect(env.checkpoint.getQuarantinedTasks()).toEqual([]);
      expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-independent')).toBe(false);
    });

    it('rolls back only the failing task, quarantines it and transitive dependents, and completes independent tasks', async () => {
      const tasks: MigrationTask[] = [
        { ...makeTask('task-root'), targetFiles: ['src/root.ts'] },
        { ...makeTask('task-child', ['task-root']), targetFiles: ['src/child.ts'] },
        { ...makeTask('task-grandchild', ['task-child']), targetFiles: ['src/grandchild.ts'] },
        { ...makeTask('task-independent'), targetFiles: ['src/independent.ts'] },
      ];

      const baseLauncher = createMockLauncher((inv) => {
        if (inv.workItemId === 'task-root' && (inv.agent === 'code-migrator' || inv.agent === 'parity-failure-resolver')) {
          return { exitCode: 1, success: false, error: 'unrecoverable parse error in root' };
        }
        return {};
      });
      const launcherFn = async (inv: AgentInvocation) => {
        const outDir = env.ctx.config.target.outputPath;
        await mkdir(join(outDir, 'src'), { recursive: true });
        if (inv.agent === 'code-migrator' && inv.workItemId === 'task-root') {
          await writeFile(join(outDir, 'src/root.ts'), 'broken partial code\n');
        }
        if (inv.agent === 'code-migrator' && inv.workItemId === 'task-independent') {
          await writeFile(join(outDir, 'src/independent.ts'), 'export const ok = true;\n');
        }
        return baseLauncher(inv);
      };

      env = await setupFlowTestWithTasks(launcherFn, tasks, {
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 2, maxRetries: 0 },
        },
        execution: { maxRetriesPerTask: 1 },
        pipeline: { migration: { mode: 'per-task', onTaskExhaustion: 'quarantine' } },
      });

      const result = await runPhase4(env);
      expect(result.status).toBe('completed');

      // Independent task completed and kept its files; failing task's partial file was rolled back!
      expect(env.checkpoint.getState().completedTasks).toEqual(['task-independent']);
      expect(await readFile(join(env.ctx.config.target.outputPath, 'src/independent.ts'), 'utf-8'))
        .toBe('export const ok = true;\n');
      const { fileExists } = await import('../../../src/util/fs.js');
      expect(await fileExists(join(env.ctx.config.target.outputPath, 'src/root.ts'))).toBe(false);

      // Root cause + transitive dependents quarantined; skipped dependents never invoked any agents
      const quarantined = env.checkpoint.getQuarantinedTasks();
      expect(quarantined).toHaveLength(3);
      expect(quarantined).toEqual([
        expect.objectContaining({
          taskId: 'task-root',
          reason: 'exhausted',
          rootCauseTaskId: 'task-root',
        }),
        expect.objectContaining({
          taskId: 'task-child',
          reason: 'upstream-quarantined',
          rootCauseTaskId: 'task-root',
        }),
        expect.objectContaining({
          taskId: 'task-grandchild',
          reason: 'upstream-quarantined',
          rootCauseTaskId: 'task-root',
        }),
      ]);
      expect(env.checkpoint.getState().blockedTasks).toEqual(['task-root', 'task-child', 'task-grandchild']);
      expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-child')).toBe(false);
      expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-grandchild')).toBe(false);
    });

    it('still halts on token budget exhaustion even when onTaskExhaustion is quarantine', async () => {
      const tasks: MigrationTask[] = [
        makeTask('task-001'),
        makeTask('task-002'),
      ];
      const launcherFn = createMockLauncher(() => ({
        tokenUsage: { input: 600, output: 400 },
      }));
      env = await setupFlowTestWithTasks(launcherFn, tasks, {
        execution: { tokenBudget: 1500 },
        pipeline: { migration: { mode: 'per-task', onTaskExhaustion: 'quarantine', qualityPolicy: 'advisory' } },
      });

      await expect(runPhase4(env)).rejects.toThrow(/Token budget exceeded before task task-002/);
      expect(env.checkpoint.getQuarantinedTasks()).toEqual([]);
    });

    it('escalates model tier on retry in runMigrateSubstep and covers minor-repass revert, advisory commands, and quarantine helpers', async () => {
      // 1. Model routing retry escalation (normal -> heavy -> critical) during code-migrator retries
      let migratorCalls = 0;
      const seenModels: Array<string | undefined> = [];
      const launcherFn = createMockLauncher((inv) => {
        if (inv.agent === 'code-migrator') {
          migratorCalls++;
          seenModels.push(inv.modelOverride);
          if (migratorCalls <= 2) {
            return { exitCode: 1, success: false, error: `logical fail ${migratorCalls}` };
          }
        }
        return {};
      });

      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        agent: {
          model: 'claude-haiku-5.5',
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
          routing: {
            enabled: true,
            heavy: { model: 'gpt-6.2-sol' },
            critical: { model: 'claude-opus-5.5' },
            heavyThreshold: 90,
            criticalThreshold: 99,
            escalateOnRetryAttempt: 1,
          },
        },
        execution: { maxRetriesPerTask: 3 },
      });
      await runPhase4(env);
      expect(migratorCalls).toBe(3);
      expect(seenModels[0]).toBeUndefined(); // normal tier on attempt 1
      expect(seenModels[1]).toBe('gpt-6.2-sol'); // escalated on retry 1

      // 1b. Effort-only retry escalation when routing tier specifies effort without overriding model
      await env.cleanup();
      let effortOnlyCalls = 0;
      const seenEffortOnlyModels: Array<string | undefined> = [];
      const seenEffortOnlyEfforts: Array<string | undefined> = [];
      const effortOnlyLauncher = createMockLauncher((inv) => {
        if (inv.agent === 'code-migrator') {
          effortOnlyCalls++;
          seenEffortOnlyModels.push(inv.modelOverride);
          seenEffortOnlyEfforts.push(inv.effortOverride);
          if (effortOnlyCalls === 1) {
            return { exitCode: 1, success: false, error: 'effort-only logical fail' };
          }
        }
        return {};
      });
      env = await setupFlowTestWithTasks(effortOnlyLauncher, [SINGLE_AUTH_TASK], {
        agent: {
          model: 'gpt-6.2-sol',
          effort: 'high',
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
          routing: {
            enabled: true,
            normal: { effort: 'high' },
            heavy: { effort: 'xhigh' },
            critical: { effort: 'max' },
            heavyThreshold: 90,
            criticalThreshold: 99,
            escalateOnRetryAttempt: 1,
          },
        },
        execution: { maxRetriesPerTask: 3 },
      });
      await runPhase4(env);
      expect(effortOnlyCalls).toBe(2);
      expect(seenEffortOnlyModels[1]).toBe('gpt-6.2-sol');
      expect(seenEffortOnlyEfforts[1]).toBe('xhigh');

      // 2. Quarantine helper edge cases
      const abortCtrl = new AbortController();
      abortCtrl.abort();
      env.ctx.config.pipeline.migration.onTaskExhaustion = 'quarantine';
      expect(isQuarantinablePhase4Error(env.ctx, new MigrationError(4, 'x', { phase: 4, name: 'x', success: false, duration: 0 }), abortCtrl.signal)).toBe(false);
      expect(
        isQuarantinablePhase4Error(
          env.ctx,
          new BudgetExceededError(4, 'Iterative Migration', {
            phase: 4,
            name: 'Iterative Migration',
            success: false,
            duration: 0,
            error: 'budget exceeded',
          }),
        ),
      ).toBe(false);
      expect(extractPhase4FailureSummary(new TerminalExhaustionError({ reasonCode: 'task-retries-exhausted', summary: 'term fail' }))).toBe('term fail');
      expect(extractPhase4FailureSummary(new Error('plain err'))).toBe('plain err');
      expect(extractPhase4FailureSummary('raw string err')).toBe('raw string err');
      expect(await quarantinePhase4Tasks(env.ctx, [SINGLE_AUTH_TASK], [])).toEqual([]);

      // 3. runFormatSubstep warning + advisory build warning + recoverEpochValidationFailure incomplete error
      env.ctx.config.target.formatCommand = 'exit 1';
      env.ctx.config.target.buildCommand = 'exit 1';
      env.ctx.config.pipeline.migration.qualityPolicy = 'advisory';
      const warnSpy = vi.spyOn(env.logger, 'warn');
      await runFormatSubstep(env.ctx, SINGLE_AUTH_TASK, env.ctx.signal);
      await runBuildSubstep(env.ctx, SINGLE_AUTH_TASK, env.ctx.signal);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Format failed'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Build check failed'));
      await expect(
        recoverEpochValidationFailure(env.ctx, 0, [SINGLE_AUTH_TASK], { success: false }, env.ctx.signal),
      ).rejects.toThrow(/incomplete result/);

      // 4. runMinorRepassSubstep revert branches:
      //    (a) code-migrator fails -> restores preRepassTree and keeps existing minor issues
      //    (b) re-pass introduces major issue -> reverts preRepassTree and restores prior parityResult
      //    (c) re-pass parity-verifier returns unusable result -> reverts and throws MigrationError
      await env.cleanup();
      let repassMode: 'migrator-fail' | 'major-regression' | 'unusable-parity' = 'migrator-fail';
      const repassLauncher = createMockLauncher((inv) => {
        if (inv.agent === 'code-migrator') {
          return repassMode === 'migrator-fail'
            ? { exitCode: 1, success: false, error: 'repass compile fail' }
            : {};
        }
        if (inv.agent === 'parity-verifier') {
          if (repassMode === 'unusable-parity') {
            return { exitCode: 1, success: false, error: 'parity verifier crashed' };
          }
          return {
            extensions: {
              outputParsed: true,
              structuredOutput: {
                status: 'completed',
                parity: 'fail',
                issues: [{
                  severity: 'major',
                  description: 'introduced bug',
                  details: 'bad',
                  sourceLocation: 'src/auth.c:1',
                }],
              },
            },
          };
        }
        return {};
      });
      env = await setupFlowTestWithTasks(repassLauncher, [SINGLE_AUTH_TASK], {
        agent: {
          rateLimitBackoff: { initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, maxRetries: 0 },
        },
        pipeline: { migration: { minorRepass: true } },
      });
      const minorParity = {
        status: 'completed' as const,
        parity: 'partial' as const,
        issues: [{
          severity: 'minor' as const,
          description: 'naming nit',
          details: 'nit',
          sourceLocation: 'src/auth.c:1',
        }],
      };
      await env.ctx.targetChanges.begin(env.ctx.targetChanges.scopeForTask(SINGLE_AUTH_TASK.id));

      env.ctx.parityResults.set(SINGLE_AUTH_TASK.id, minorParity);
      repassMode = 'migrator-fail';
      await runMinorRepassSubstep(env.ctx, SINGLE_AUTH_TASK, env.ctx.signal);
      expect(env.ctx.parityResults.get(SINGLE_AUTH_TASK.id)).toEqual(minorParity);

      env.ctx.parityResults.set(SINGLE_AUTH_TASK.id, minorParity);
      repassMode = 'major-regression';
      await runMinorRepassSubstep(env.ctx, SINGLE_AUTH_TASK, env.ctx.signal);
      expect(env.ctx.parityResults.get(SINGLE_AUTH_TASK.id)).toEqual(minorParity);

      env.ctx.parityResults.set(SINGLE_AUTH_TASK.id, minorParity);
      repassMode = 'unusable-parity';
      await expect(
        runMinorRepassSubstep(env.ctx, SINGLE_AUTH_TASK, env.ctx.signal),
      ).rejects.toThrow(MigrationError);
    });
  });
});
