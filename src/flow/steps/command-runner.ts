/**
 * Target build/test/format/lint command execution, infrastructure error
 * classification, and automated agent recovery loop.
 */

import { join } from 'node:path';
import type { MigrationTask } from '../../agents/types.js';
import { toAgentRemediationContext } from '../../agents/types.js';
import { spawnWithTimeout, resolveCommandPath } from '../../util/process.js';
import { ensureDir, atomicWrite } from '../../util/fs.js';
import type {
  MigrationFlowContext,
  CommandExecutionResult,
  RetryTargetDetails,
} from '../context.js';
import { PHASE } from '../phases.js';
import {
  buildInvocation,
  getRuntimeTimeout,
  launchAgentWithInfraRetry,
  recordTokens,
} from './model-routing.js';
import { commitForAgent } from './git-automation.js';
import {
  buildRemediationContext,
  raiseTerminalExhaustion,
  recordRetryTarget,
  taskScopePayload,
} from './parity-helpers.js';

// ─── Infrastructure Error Detection ──────────────────────────────────────

export interface ClassifyErrorOptions {
  /** Command label (e.g. 'build', 'test', 'format', 'lint'). */
  label?: string;
  /** True when the process was killed due to timeout or abort. */
  killed?: boolean;
}

/**
 * Unambiguous OS, filesystem, process, or toolchain infrastructure failures.
 * Matched across all commands including test runs.
 */
const UNAMBIGUOUS_INFRA_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /blocking waiting for file lock/i, label: 'file-lock' },
  { pattern: /could not acquire lock/i, label: 'file-lock' },
  { pattern: /lock file .* is locked/i, label: 'file-lock' },
  { pattern: /\b(?:ELOCK|ELOCKED)\b/i, label: 'file-lock' },
  { pattern: /signal:\s*killed|\bSIGKILL\b|killed by signal 9/i, label: 'process-killed' },
  { pattern: /Cannot allocate memory|\bOOM[- ]?killer\b|fatal error:\s*out of memory|JavaScript heap out of memory/i, label: 'oom' },
  { pattern: /no space left on device|\bENOSPC\b/i, label: 'disk-full' },
  { pattern: /read-only file system|\bEROFS\b/i, label: 'fs-readonly' },
  { pattern: /could not resolve host|DNS resolution failed/i, label: 'network' },
  { pattern: /failed to download|registry .* unavailable/i, label: 'network' },
  { pattern: /HTTP\/2 GOAWAY/i, label: 'network' },
  { pattern: /command hung|timed out.*command/i, label: 'hung' },
];

/**
 * Additional infrastructure/transport patterns for non-test commands or
 * unscoped error text. Skipped when `label === 'test'` because unit-test output
 * routinely includes test names or assertions mentioning timeouts, 429s,
 * connection refused, permission denied, or OOM.
 */
const GENERAL_INFRA_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:HTTP(?:\/[\d.]+)?|Error)\s+429\b|\b429\s+Too Many Requests|rate[ _-]?limit(?:ed|ing)?|too many requests|quota exceeded|hit a rate limit/i, label: 'rate-limit' },
  { pattern: /\bout of memory\b/i, label: 'oom' },
  { pattern: /network error|connection (?:refused|reset|timed out|terminated|closed)/i, label: 'network' },
  { pattern: /\bGOAWAY\b|connection_error|(?:HTTP(?:\/[\d.]+)?|Error|API returned)\s+(?:502|503|504)\b|\b(?:502|503|504)\s+(?:bad gateway|service (?:temporarily )?unavailable|gateway timeout)|service (?:temporarily )?unavailable|bad gateway|gateway timeout|\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|socket hang up/i, label: 'network' },
  { pattern: /\btimed?\s+out\b|\btimeout\b|deadline exceeded/i, label: 'timeout' },
  { pattern: /\bpermission denied\b|\bEACCES\b/i, label: 'permission' },
];

export function classifyError(
  errorOutput: string,
  options?: ClassifyErrorOptions,
): string | undefined {
  for (const { pattern, label } of UNAMBIGUOUS_INFRA_PATTERNS) {
    if (pattern.test(errorOutput)) return label;
  }
  if (options?.killed) return 'hung';
  if (options?.label === 'test') return undefined;
  for (const { pattern, label } of GENERAL_INFRA_PATTERNS) {
    if (pattern.test(errorOutput)) return label;
  }
  return undefined;
}

// ─── Command Execution ─────────────────────────────────────────────────

export async function runCommand(
  ctx: MigrationFlowContext,
  label: string,
  command: string,
  taskId: string,
  signal: AbortSignal = ctx.signal,
): Promise<CommandExecutionResult> {
  if (ctx.phase4Snapshot) {
    if (label === 'build') ctx.phase4Snapshot.buildCommandRuns++;
    if (label === 'test') ctx.phase4Snapshot.testCommandRuns++;
    if (label === 'format') ctx.phase4Snapshot.formatCommandRuns++;
    if (label === 'lint') ctx.phase4Snapshot.lintCommandRuns++;
  }
  return ctx.buildLimiter(async () => {
    const commandTimeout = ctx.config.options.commandTimeout;
    const timeout = commandTimeout > 0 ? commandTimeout : getRuntimeTimeout(ctx);
    ctx.logger.info(`Running ${label} command for task ${taskId}: ${command}`);
    try {
      const resolvedPath = ctx.launcher.getResolvedPath()
        ?? await resolveCommandPath(ctx.config.environment);
      const result = await spawnWithTimeout('sh', ['-c', command], {
        cwd: ctx.config.target.outputPath,
        timeout,
        signal,
        env: { ...process.env, ...(resolvedPath ? { PATH: resolvedPath } : {}) },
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
    wave?: number;
    retryScope?: RetryTargetDetails['scope'];
    artifactPaths?: string[];
    failureSummary?: string;
    expectedSuccessCondition?: string;
    suppressTerminalOnExhaustion?: boolean;
    signal?: AbortSignal;
  },
): Promise<boolean> {
  const maxAttempts = ctx.config.options.maxRetriesPerTask;
  const maxInfraRetries = ctx.config.options.maxInfraRetries ?? 3;
  const retryScope = options?.retryScope ?? 'command';
  const artifactPaths = options?.artifactPaths ?? [...task.sourceFiles, ...task.targetFiles];
  const expectedSuccessCondition = options?.expectedSuccessCondition ?? `${label} command succeeds for ${task.id}`;

  const signal = options?.signal ?? ctx.signal;
  let cmdResult = options?.initialFailure ?? await runCommand(ctx, label, command, task.id, signal);
  if (cmdResult.success) return true;
  const recoveryLoopStartedAt = Date.now();

  // Infrastructure retry loop
  let infraAttempt = 0;
  while (cmdResult.infraError && infraAttempt < maxInfraRetries) {
    infraAttempt++;
    if (ctx.phase4Snapshot) ctx.phase4Snapshot.commandInfraRetries++;
    const backoffMs = Math.min(1000 * Math.pow(2, infraAttempt - 1), 30_000);
    ctx.logger.warn(
      `${label} failed for ${task.id} with infra error "${cmdResult.infraError}", ` +
      `infra retry ${infraAttempt}/${maxInfraRetries} (backoff ${backoffMs}ms)`,
    );
    await new Promise(resolve => setTimeout(resolve, backoffMs));
    cmdResult = await runCommand(ctx, label, command, task.id, signal);
    if (cmdResult.success) {
      if (ctx.phase4Snapshot) ctx.phase4Snapshot.recoveryLoopTimeMs += Date.now() - recoveryLoopStartedAt;
      ctx.logger.info(`${label} recovered for ${task.id} after infra retry ${infraAttempt}`);
      return true;
    }
  }
  if (cmdResult.success) return true;

  // Code-quality recovery loop
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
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
      'parity-failure-resolver', PHASE.MIGRATION, task.id,
      {
        failureReport: cmdResult.logPath ?? cmdResult.rawError ?? cmdResult.error,
        failureType: label,
        sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        kbEntry: task.knowledgeBaseRef,
        attemptNumber: attempt,
        ...taskScopePayload(task),
        remediationContext: toAgentRemediationContext(remediationContext),
      },
    );
    const recoveryInv = buildInvocation(ctx, 'parity-failure-resolver', recoveryCtx, PHASE.MIGRATION, task.id);
    const recoveryResult = await launchAgentWithInfraRetry(ctx, recoveryInv, signal);
    recordTokens(ctx, recoveryResult, PHASE.MIGRATION);
    await ctx.targetChanges.trackFiles(
      ctx.targetChanges.scopeForTask(task.id),
      recoveryResult.extensions.outputFiles ?? task.targetFiles,
    );
    if (!recoveryResult.success) {
      ctx.logger.warn(`Parity-failure-resolver failed for ${task.id} on attempt ${attempt}`);
      continue;
    }
    await commitForAgent(ctx, 'parity-failure-resolver', PHASE.MIGRATION, task.id, task.name);

    // Re-verify immediately — skip redundant code-migrator when the resolver fixed it.
    cmdResult = await runCommand(ctx, label, command, task.id, signal);
    if (cmdResult.success) {
      if (ctx.phase4Snapshot) ctx.phase4Snapshot.recoveryLoopTimeMs += Date.now() - recoveryLoopStartedAt;
      ctx.logger.info(`${label} recovered for ${task.id} on attempt ${attempt} via parity-failure-resolver`);
      return true;
    }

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
      'code-migrator', PHASE.MIGRATION, task.id,
      {
        sourceFiles: task.sourceFiles, targetFiles: task.targetFiles,
        kbEntry: task.knowledgeBaseRef,
        ...taskScopePayload(task),
        remediationContext: toAgentRemediationContext(reMigrateRemediation),
      },
    );
    const reMigrateInv = buildInvocation(ctx, 'code-migrator', reMigrateCtx, PHASE.MIGRATION, task.id);
    const reMigrateResult = await launchAgentWithInfraRetry(ctx, reMigrateInv, signal);
    recordTokens(ctx, reMigrateResult, PHASE.MIGRATION);
    await ctx.targetChanges.trackFiles(
      ctx.targetChanges.scopeForTask(task.id),
      reMigrateResult.extensions.outputFiles ?? task.targetFiles,
    );
    if (!reMigrateResult.success) {
      ctx.logger.warn(`Re-migration failed for ${task.id} on ${label} recovery attempt ${attempt}`);
      continue;
    }
    await commitForAgent(ctx, 'code-migrator', PHASE.MIGRATION, task.id, task.name);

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
