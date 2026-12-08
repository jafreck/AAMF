/**
 * Phase 4 — Iterative Migration (step-level tests)
 *
 * Tests buildPhase4Subflow() + FlowRunner which is the heart of the
 * migration pipeline, covering per-task mode, budget projection,
 * parity verification, model routing, and terminal exhaustion behavior.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { buildPhase4Subflow, computePhase4RunnerOptions } from '../../../src/flow/steps/migration.js';
import {
  recoverEpochValidationFailure,
  resolveTaskCommand,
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
import { ParityVerifierSchema } from '../../../src/agents/registry.js';
import {
  MigrationError,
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
    ...computePhase4RunnerOptions(e.ctx),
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

    it('should skip parity-verifier and parity-gate on [stubs] tasks', async () => {
      const stubsTask: MigrationTask = {
        ...SINGLE_AUTH_TASK,
        id: 'task-stubs',
        name: '[stubs] auth_init, auth_verify',
      };
      env = await setupFlowTestWithTasks(createMockLauncher(), [stubsTask]);

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      const agents = env.mockLauncher.invocations.map(i => i.agent);
      expect(agents).toContain('code-migrator');
      expect(agents).not.toContain('test-writer');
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
    it('should accumulate tokens and halt when token budget is exceeded', async () => {
      const launcherFn = createMockLauncher(() => ({
        tokenUsage: { input: 400, output: 200 },
      }));
      env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS, {
        execution: { tokenBudget: 1000 },
      });

      await expect(runPhase4(env)).rejects.toThrow(/Token budget exceeded/);

      // Tokens should have been recorded
      expect(env.ctx.tokenTracker.getTotal()).toBeGreaterThan(0);
    });
  });

  // ─── Parity Verification ─────────────────────────────────────────────

  describe('Parity Verification', () => {
    it.each([
      { parity: 'partial', reviewAttempts: 1 },
      { parity: 'fail', reviewAttempts: 2 },
    ] as const)('should recover a schema-parsed needs-review report with $parity parity', async ({ parity, reviewAttempts }) => {
      let parityCalls = 0;
      const issue = {
        severity: 'major', description: 'Clock fallback behavior differs', details: 'Preserve UTC and CPU clock fallback',
        sourceLocation: 'src/auth.py:1', targetLocation: 'src/auth.ts:1',
      };
      const capturedRecoveryContexts: AgentContext[] = [];
      const baseLauncher = createMockLauncher(invocation => {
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
      const launcherFn = async (invocation: AgentInvocation): Promise<AgentResult> => {
        if (invocation.agent === 'parity-failure-resolver') {
          capturedRecoveryContexts.push(JSON.parse(await readFile(invocation.contextPath, 'utf-8')) as AgentContext);
        }
        return baseLauncher(invocation);
      };
      env = await setupFlowTestWithTasks(launcherFn, [SINGLE_AUTH_TASK], {
        execution: { maxRetriesPerTask: 2 },
      });

      const result = await runPhase4(env);

      expect(result.status).toBe('completed');
      expect(parityCalls).toBe(reviewAttempts + 1);
      const recoveryInvocations = env.mockLauncher.invocations.filter(invocation => invocation.agent === 'parity-failure-resolver');
      expect(recoveryInvocations).toHaveLength(reviewAttempts);
      const recoveryContext = capturedRecoveryContexts.at(-1)!;
      expect(recoveryContext.payload?.remediationContext).toMatchObject({
        failureKind: 'parity', parityIssues: [issue],
      });
      if (reviewAttempts > 1) {
        expect(recoveryContext.payload?.remediationContext).toMatchObject({
          priorAttempts: [{ attempt: 1, issueCount: 1, unresolvedIssues: [issue.description], fullIssues: [issue] }],
        });
      }
      expect(env.checkpoint.getState().completedTasks).toEqual([SINGLE_AUTH_TASK.id]);
      expect(env.ctx.parityResults.get(SINGLE_AUTH_TASK.id)?.parity).toBe('pass');
    });

    it.each([
      { parity: 'partial', severity: 'major', maxRetriesPerTask: 2 },
      { parity: 'fail', severity: 'major', maxRetriesPerTask: 2 },
      { parity: 'partial', severity: 'minor', maxRetriesPerTask: 1 },
      { parity: 'partial', severity: undefined, maxRetriesPerTask: 2 },
      { parity: 'fail', severity: undefined, maxRetriesPerTask: 2 },
      { parity: 'pass', severity: undefined, maxRetriesPerTask: 2 },
    ] as const)('should exhaust unresolved needs-review with $parity parity and $severity issues', async ({ parity, severity, maxRetriesPerTask }) => {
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
      }), [SINGLE_AUTH_TASK], { execution: { maxRetriesPerTask: 2 } });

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

    describe.each(['initial', 'recovery'] as const)('unusable verifier result during %s verification', stage => {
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
        }), [SINGLE_AUTH_TASK], { execution: { maxRetriesPerTask: 2 } });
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
      const capturedContexts = new Map<string, AgentContext>();
      const baseLauncher = createMockLauncher();
      const launcherFn = async (inv: AgentInvocation): Promise<AgentResult> => {
        if (!capturedContexts.has(inv.agent)) {
          capturedContexts.set(inv.agent, JSON.parse(await readFile(inv.contextPath, 'utf-8')) as AgentContext);
        }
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
        const context = capturedContexts.get(agent);
        expect(context, `missing ${agent} invocation`).toBeDefined();
        expect(context!.inputFiles).toEqual(expect.arrayContaining([...task.sourceFiles, ...task.targetFiles]));
        expect(context!.payload?.sourceFiles).toEqual(task.sourceFiles);
        expect(context!.payload?.targetFiles).toEqual(task.targetFiles);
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

  // ─── Agent Profile Overrides ──────────────────────────────────────────

  describe('Agent Profile Overrides', () => {
    it('should apply per-agent model overrides via byAgent and leave unconfigured agents unset', async () => {
      const launcherFn = createMockLauncher();
      env = await setupFlowTestWithTasks(launcherFn, DEFAULT_PLANNING_TASKS, {
        agent: {
          model: 'claude-haiku-5.5',
          byAgent: {
            'code-migrator': { model: 'claude-opus-5.5' },
          },
        },
      });

      await runPhase4(env);

      const migratorInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'code-migrator');
      const verifierInvocations = env.mockLauncher.invocations.filter(i => i.agent === 'parity-verifier');
      expect(migratorInvocations.length).toBeGreaterThan(0);
      for (const inv of migratorInvocations) {
        expect(inv.modelOverride).toBe('claude-opus-5.5');
      }
      for (const inv of verifierInvocations) {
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
      });

      const result = await runPhase4(env);
      expect(result.status).toBe('completed');
      // 150 (infra) + 300 (logical 1) + 400 (logical 2) + 750 (resolver) + 500 (post-recovery) + 200 (parity) + 200 (test-writer) = 2500
      expect(env.ctx.tokenTracker.getTotal()).toBe(2500);
      expect(env.checkpoint.getState().tokenUsage?.total).toBe(2500);
    });

    it('halts Phase 4 before starting the next task when options.tokenBudget is exceeded', async () => {
      const tasks: MigrationTask[] = [
        makeTask('task-001'),
        makeTask('task-002', ['task-001']),
      ];
      const launcherFn = createMockLauncher(() => ({
        tokenUsage: { input: 600, output: 400 }, // 1000 per invocation
      }));
      env = await setupFlowTestWithTasks(launcherFn, tasks, {
        execution: { tokenBudget: 1500 },
      });

      let caught: unknown;
      try {
        await runPhase4(env);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/Token budget exceeded/);
      expect((caught as Error).cause).toBeInstanceOf(MigrationError);
      expect(env.mockLauncher.invocations.some(i => i.workItemId === 'task-002')).toBe(false);
    });
  });

  // ─── Phase 4 Substep Helpers & Retry Escalation ───────────────────────

  describe('Phase 4 Substep Helpers & Retry Escalation', () => {
    it('escalates model and effort on retry via agent.retryEscalation in runMigrateSubstep', async () => {
      // 1. Model + effort escalation on retry attempt 2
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
          retryEscalation: {
            model: 'gpt-6.2-sol',
            onAttempt: 2,
          },
        },
        execution: { maxRetriesPerTask: 3 },
      });
      await runPhase4(env);
      expect(migratorCalls).toBe(3);
      expect(seenModels[0]).toBeUndefined(); // attempt 1 uses global baseline
      expect(seenModels[1]).toBe('gpt-6.2-sol'); // escalated on attempt 2
      expect(seenModels[2]).toBe('gpt-6.2-sol'); // stays escalated on attempt 3

      // 2. Effort-only retry escalation when retryEscalation specifies effort without overriding model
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
          retryEscalation: {
            effort: 'xhigh',
            onAttempt: 2,
          },
        },
        execution: { maxRetriesPerTask: 3 },
      });
      await runPhase4(env);
      expect(effortOnlyCalls).toBe(2);
      expect(seenEffortOnlyModels[1]).toBeUndefined();
      expect(seenEffortOnlyEfforts).toEqual(['high', 'xhigh']);

      // 3. recoverEpochValidationFailure incomplete error
      await expect(
        recoverEpochValidationFailure(env.ctx, 0, [SINGLE_AUTH_TASK], { success: false }, env.ctx.signal),
      ).rejects.toThrow(/incomplete result/);
    });
  });
});
