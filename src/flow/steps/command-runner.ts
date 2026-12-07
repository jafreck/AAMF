/**
 * Target build/test/format/lint command execution, infrastructure error
 * classification, and automated agent recovery loop.
 */

import { join } from 'node:path';
import { classifyCommandError, type ErrorClassifierOptions } from '@cadre-dev/framework/runtime';
import type { InvocationReason, MigrationTask } from '../../agents/types.js';
import { toAgentRemediationContext } from '../../agents/types.js';
import { abortableSleep, resolveCommandPath } from '../../util/process.js';
import { runTargetCommand } from '../../core/run-target-command.js';
import { ensureDir, atomicWrite } from '../../util/fs.js';
import type {
  MigrationFlowContext,
  CommandExecutionResult,
  RetryTargetDetails,
} from '../context.js';
import { PHASE, type PhaseId } from '../phases.js';
import { PHASE_NAMES } from '../phase-registry.js';
import { AGENT_REGISTRY } from '../../agents/registry.js';
import { syncTransactionAddedTargetModules } from '../../languages/index.js';
import { assertBudgetAvailable } from './phase-errors.js';
import {
  buildInvocation,
  getRuntimeTimeout,
  launchAgentWithInfraRetry,
} from './model-routing.js';
import {
  buildRemediationContext,
  raiseTerminalExhaustion,
  recordRetryTarget,
  taskScopePayload,
} from './parity-helpers.js';

// ─── Infrastructure Error Detection ──────────────────────────────────────

export type ClassifyErrorOptions = ErrorClassifierOptions;

export function classifyError(
  errorOutput: string,
  options?: ClassifyErrorOptions,
): string | undefined {
  return classifyCommandError(errorOutput, options);
}

// ─── Command Execution ─────────────────────────────────────────────────

export async function runCommand(
  ctx: MigrationFlowContext,
  label: string,
  command: string,
  taskId: string,
  signal: AbortSignal = ctx.signal,
  cwd: string = ctx.config.target.outputPath,
): Promise<CommandExecutionResult> {
  if (ctx.phase4Snapshot) {
    if (label === 'build') ctx.phase4Snapshot.buildCommandRuns++;
    if (label === 'test') ctx.phase4Snapshot.testCommandRuns++;
    if (label === 'format') ctx.phase4Snapshot.formatCommandRuns++;
    if (label === 'lint') ctx.phase4Snapshot.lintCommandRuns++;
  }
  return ctx.buildLimiter(async () => {
    const commandTimeout = ctx.config.execution.commandTimeout;
    const timeout = commandTimeout > 0 ? commandTimeout : getRuntimeTimeout(ctx);
    ctx.logger.info(`Running ${label} command for task ${taskId}: ${command}`);
    try {
      const resolvedPath = ctx.launcher.getResolvedPath()
        ?? await resolveCommandPath(ctx.config.environment);
      const result = await runTargetCommand(ctx.nativeConfinement, cwd, 'sh', ['-c', command], {
        cwd,
        timeout,
        signal,
        env: { ...process.env, ...(ctx.nativeConfinement || cwd !== ctx.config.target.outputPath ? { AAMF_TARGET_PATH: cwd } : {}), ...(resolvedPath ? { PATH: resolvedPath } : {}) },
      });

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const commandLogDir = {
        build: ctx.paths.logsCommandBuildDir,
        test: ctx.paths.logsCommandTestDir,
        format: ctx.paths.logsCommandFormatDir,
        lint: ctx.paths.logsCommandLintDir,
      }[label] ?? ctx.paths.logsCommandBuildDir;
      await ensureDir(commandLogDir);
      const logPath = join(commandLogDir, `${taskId}-${timestamp}.log`);
      const logContent = `=== COMMAND: ${command} ===\n=== EXIT CODE: ${result.exitCode} ===\n\n=== STDOUT ===\n${result.stdout}\n\n=== STDERR ===\n${result.stderr}\n`;
      await atomicWrite(logPath, logContent);

      if (result.exitCode !== 0 || result.killed) {
        const combinedOutput = `${result.stdout}\n${result.stderr}`;
        const errorText = result.killed
          ? `${label} command hung (timed out after ${timeout}ms). See full output: ${logPath}`
          : `${label} failed (exit code ${result.exitCode}). See full output: ${logPath}`;
        ctx.logger.error(errorText);
        const infraLabel = classifyError(combinedOutput, { label, killed: result.killed });
        return { success: false, error: errorText, infraError: infraLabel, rawError: combinedOutput, logPath };
      }

      ctx.logger.info(`${label} command succeeded for task ${taskId}`);
      return { success: true };
    } catch (err) {
      const errorText = `${label} command error: ${err instanceof Error ? err.message : String(err)}`;
      ctx.logger.error(errorText);
      return { success: false, error: errorText, infraError: classifyError(errorText) };
    }
  });
}

export async function runCommandWithRecovery(
  ctx: MigrationFlowContext,
  label: string,
  command: string,
  task: MigrationTask,
  options?: {
    initialFailure?: CommandExecutionResult;
    phase?: PhaseId;
    wave?: number;
    retryScope?: RetryTargetDetails['scope'];
    artifactPaths?: string[];
    failureSummary?: string;
    expectedSuccessCondition?: string;
    maxAttempts?: number;
    suppressTerminalOnExhaustion?: boolean;
    signal?: AbortSignal;
  },
): Promise<boolean> {
  const phase = options?.phase ?? PHASE.MIGRATION;
  const maxAttempts = options?.maxAttempts ?? ctx.config.execution.maxRetriesPerTask;
  const maxInfraRetries = ctx.config.execution.commandInfraRetries ?? 3;
  const retryScope = options?.retryScope ?? 'command';
  const artifactPaths = options?.artifactPaths ?? [...task.sourceFiles, ...task.targetFiles];
  const expectedSuccessCondition = options?.expectedSuccessCondition ?? `${label} command succeeds for ${task.id}`;

  const signal = options?.signal ?? ctx.signal;
  let cmdResult = options?.initialFailure ?? await runCommand(ctx, label, command, task.id, signal);
  if (cmdResult.success) return true;
  const recoveryLoopStartedAt = Date.now();

  // Infrastructure retry loop
  let infraAttempt = 0;
  while (cmdResult.infraError && infraAttempt < maxInfraRetries && !signal.aborted) {
    infraAttempt++;
    if (ctx.phase4Snapshot) ctx.phase4Snapshot.commandInfraRetries++;
    const backoffMs = Math.min(1000 * Math.pow(2, infraAttempt - 1), 30_000);
    ctx.logger.warn(
      `${label} failed for ${task.id} with infra error "${cmdResult.infraError}", ` +
      `infra retry ${infraAttempt}/${maxInfraRetries} (backoff ${backoffMs}ms)`,
    );
    try {
      await abortableSleep(backoffMs, signal, `${label} infra retry cancelled for ${task.id}`);
    } catch {
      break;
    }
    if (signal.aborted) break;
    cmdResult = await runCommand(ctx, label, command, task.id, signal);
    if (cmdResult.success) {
      if (ctx.phase4Snapshot) ctx.phase4Snapshot.recoveryLoopTimeMs += Date.now() - recoveryLoopStartedAt;
      ctx.logger.info(`${label} recovered for ${task.id} after infra retry ${infraAttempt}`);
      return true;
    }
  }
  if (cmdResult.success) return true;
  if (signal.aborted) return false;

  // Code-quality recovery loop
  const phaseName = PHASE_NAMES[phase] ?? `Phase ${phase}`;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    assertBudgetAvailable(
      ctx,
      phase,
      phaseName,
      `${label} recovery for ${task.id} (attempt ${attempt}/${maxAttempts})`,
    );
    if (ctx.phase4Snapshot) ctx.phase4Snapshot.commandRecoveryAttempts++;
    const attemptSummary = (attempt === 1 ? options?.failureSummary : undefined)
      ?? cmdResult.error
      ?? `${label} command failed`;
    const attemptArtifactPaths = cmdResult.logPath
      ? [...artifactPaths, cmdResult.logPath]
      : artifactPaths;

    await recordRetryTarget(ctx, {
      scope: retryScope, attempt, maxAttempts,
      taskId: task.id, wave: options?.wave, check: label,
      summary: attemptSummary,
    });

    const remediationContext = buildRemediationContext({
      failureKind: label,
      failureSummary: attemptSummary,
      taskId: task.id, wave: options?.wave, check: label,
      artifactPaths: attemptArtifactPaths, expectedSuccessCondition,
    });

    const recoveryCtx = await ctx.contextBuilder.buildContext(
      'parity-failure-resolver', phase, task.id,
      {
        failureReport: cmdResult.logPath ?? cmdResult.rawError ?? cmdResult.error,
        failureType: label,
        sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        attemptNumber: attempt,
        ...taskScopePayload(task, ctx.config.source.path, ctx),
        remediationContext: toAgentRemediationContext(remediationContext),
      },
    );
    const recoveryReason: InvocationReason = retryScope === 'wave' ? 'epoch-convergence' : 'task-retry';
    const recoveryInv = buildInvocation(ctx, 'parity-failure-resolver', recoveryCtx, phase, task.id, task);
    recoveryInv.extensions = {
      ...recoveryInv.extensions,
      attemptNumber: attempt,
      maxAttempts,
      invocationReason: recoveryReason,
    };
    const recoveryResult = await launchAgentWithInfraRetry(ctx, recoveryInv, signal);
    if (!recoveryResult.success) {
      ctx.logger.warn(`Parity-failure-resolver failed for ${task.id} on attempt ${attempt}`);
      continue;
    }

    await syncTransactionAddedTargetModules(
      ctx.config.target.language,
      ctx.config.target.outputPath,
      ctx.targetChanges,
      ctx.logger,
      ctx.config.languages,
    );

    // Re-verify immediately — skip redundant code-migrator when the resolver fixed it.
    cmdResult = await runCommand(ctx, label, command, task.id, signal);
    if (cmdResult.success) {
      if (ctx.phase4Snapshot) ctx.phase4Snapshot.recoveryLoopTimeMs += Date.now() - recoveryLoopStartedAt;
      ctx.logger.info(`${label} recovered for ${task.id} on attempt ${attempt} via parity-failure-resolver`);
      return true;
    }

    if (!(AGENT_REGISTRY['code-migrator'].phases as readonly number[]).includes(phase)) {
      continue;
    }

    assertBudgetAvailable(
      ctx,
      phase,
      phaseName,
      `${label} code-migrator recovery for ${task.id} (attempt ${attempt}/${maxAttempts})`,
    );

    const rawNotes = recoveryResult.extensions.structuredOutput?.['notes'];
    const resolverNotes = typeof rawNotes === 'string' && rawNotes.trim().length > 0
      ? rawNotes.trim()
      : undefined;
    const reMigrateRemediation = buildRemediationContext({
      failureKind: label,
      failureSummary: cmdResult.error ?? `${label} command failed after parity-failure-resolver`,
      taskId: task.id, wave: options?.wave, check: label,
      artifactPaths: cmdResult.logPath ? [...artifactPaths, cmdResult.logPath] : artifactPaths,
      expectedSuccessCondition,
    });
    reMigrateRemediation.priorAttempts = [{
      attempt,
      issueCount: 1,
      unresolvedIssues: [reMigrateRemediation.failureSummary],
    }];
    if (resolverNotes) {
      reMigrateRemediation.resolverNotes = resolverNotes;
    }

    const reMigrateCtx = await ctx.contextBuilder.buildContext(
      'code-migrator', phase, task.id,
      {
        sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        ...taskScopePayload(task, ctx.config.source.path, ctx),
        remediationContext: toAgentRemediationContext(reMigrateRemediation),
      },
    );
    const reMigrateInv = buildInvocation(ctx, 'code-migrator', reMigrateCtx, phase, task.id, task);
    reMigrateInv.extensions = {
      ...reMigrateInv.extensions,
      attemptNumber: attempt,
      maxAttempts,
      invocationReason: recoveryReason,
    };
    const reMigrateResult = await launchAgentWithInfraRetry(ctx, reMigrateInv, signal);
    if (!reMigrateResult.success) {
      ctx.logger.warn(`Re-migration failed for ${task.id} on ${label} recovery attempt ${attempt}`);
      continue;
    }

    await syncTransactionAddedTargetModules(
      ctx.config.target.language,
      ctx.config.target.outputPath,
      ctx.targetChanges,
      ctx.logger,
      ctx.config.languages,
    );

    cmdResult = await runCommand(ctx, label, command, task.id, signal);
    if (cmdResult.success) {
      if (ctx.phase4Snapshot) ctx.phase4Snapshot.recoveryLoopTimeMs += Date.now() - recoveryLoopStartedAt;
      ctx.logger.info(`${label} recovered for ${task.id} on attempt ${attempt}`);
      return true;
    }
  }

  if (ctx.phase4Snapshot) ctx.phase4Snapshot.recoveryLoopTimeMs += Date.now() - recoveryLoopStartedAt;

  if (options?.suppressTerminalOnExhaustion) {
    ctx.logger.warn(
      `${label} recovery exhausted for ${task.id} after ${maxAttempts} attempt(s); deferring to wave convergence limits`,
    );
    return false;
  }
  await raiseTerminalExhaustion(ctx, {
    reasonCode: 'command-recovery-exhausted', taskId: task.id, check: label,
    summary: cmdResult.error ?? `${label} command failed after ${maxAttempts} recovery attempts`,
  });
  return false;
}
