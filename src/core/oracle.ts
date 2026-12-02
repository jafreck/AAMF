/**
 * Executable differential & golden oracle execution and recovery.
 *
 * Grounds migration parity in real legacy-vs-target execution:
 *   - Phase 1 (`runOracleCapture`): runs `oracle.captureCommand` in `source.path`
 *     before migration to capture golden fixtures/vectors.
 *   - Phase 5 (`runOracleVerify` / `runOracleVerifyWithRecovery`): runs
 *     `oracle.verifyCommand` in `target.outputPath` and/or
 *     `oracle.differentialCommand` in `projectRoot`, invoking
 *     `parity-failure-resolver` on mismatches before failing Phase 5.
 */

import { join } from 'node:path';
import type { PhaseResult, PriorRecoveryAttempt } from '../agents/types.js';
import { toAgentRemediationContext } from '../agents/types.js';
import type { MigrationFlowContext } from '../flow/context.js';
import { PHASE } from '../flow/phases.js';
import {
  assertPhaseSuccess,
  buildInvocation,
  buildRemediationContext,
  finalizePhaseTransaction,
  getRuntimeTimeout,
  launchAgentWithInfraRetry,
  recordRetryTarget,
  recordTokens,
  rollbackPhaseCandidate,
} from '../flow/steps/shared.js';
import { atomicWrite, ensureDir } from '../util/fs.js';
import { resolveCommandPath, spawnWithTimeout } from '../util/process.js';

export interface OracleVerifyResult {
  passed: boolean;
  outputPath?: string;
  error?: string;
  diffSummary?: string;
}

interface OracleCommandSpec {
  label: 'capture' | 'verify' | 'differential';
  command: string;
  cwd: string;
}

interface OracleCommandOutcome {
  spec: OracleCommandSpec;
  passed: boolean;
  exitCode: number | null;
  killed: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  error?: string;
}

function getOraclePaths(ctx: MigrationFlowContext): { oracleDir: string; oracleLogDir: string } {
  return {
    oracleDir: join(ctx.paths.root, 'artifacts', 'oracle'),
    oracleLogDir: join(ctx.paths.logsCommandsDir, 'oracle'),
  };
}

function resolveOracleTimeout(ctx: MigrationFlowContext): number {
  const oracleTimeout = ctx.config.oracle?.timeout;
  if (oracleTimeout !== undefined && oracleTimeout > 0) return oracleTimeout;
  const commandTimeout = ctx.config.options.commandTimeout;
  return commandTimeout > 0 ? commandTimeout : getRuntimeTimeout(ctx);
}

function buildOracleEnv(
  ctx: MigrationFlowContext,
  oracleDir: string,
  resolvedPath?: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(resolvedPath ? { PATH: resolvedPath } : {}),
    AAMF_SOURCE_PATH: ctx.config.source.path,
    AAMF_TARGET_PATH: ctx.config.target.outputPath,
    AAMF_ORACLE_DIR: oracleDir,
  };
}

/**
 * Extract a concise, bounded diff summary from oracle stdout/stderr for logs
 * and failure remediation prompts.
 */
export function summarizeOracleDiff(
  stdout: string,
  stderr: string,
  maxLines = 25,
  maxChars = 2000,
): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
  if (!combined) return '(no output)';

  const lines = combined.split(/\r?\n/);
  const truncatedLines = lines.slice(0, maxLines);
  let summary = truncatedLines.join('\n');
  const omittedLines = lines.length - truncatedLines.length;
  if (omittedLines > 0) {
    summary += `\n... (${omittedLines} more line(s))`;
  }
  if (summary.length > maxChars) {
    summary = `${summary.slice(0, maxChars)}\n... (truncated)`;
  }
  return summary;
}

async function executeOracleCommand(
  spec: OracleCommandSpec,
  env: NodeJS.ProcessEnv,
  timeout: number,
  signal: AbortSignal,
): Promise<OracleCommandOutcome> {
  const start = Date.now();
  try {
    const result = await spawnWithTimeout('sh', ['-c', spec.command], {
      cwd: spec.cwd,
      timeout,
      signal,
      env,
    });
    const passed = result.exitCode === 0 && !result.killed;
    const error = passed
      ? undefined
      : result.killed
        ? `oracle ${spec.label} command hung (timed out after ${timeout}ms)`
        : `oracle ${spec.label} command failed (exit code ${result.exitCode})`;
    return {
      spec,
      passed,
      exitCode: result.exitCode,
      killed: result.killed,
      durationMs: Date.now() - start,
      stdout: result.stdout,
      stderr: result.stderr,
      error,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      spec,
      passed: false,
      exitCode: null,
      killed: false,
      durationMs: Date.now() - start,
      stdout: '',
      stderr: message,
      error: `oracle ${spec.label} command error: ${message}`,
    };
  }
}

function formatOutcomeLogSection(outcome: OracleCommandOutcome): string {
  return [
    `=== ORACLE CHECK: ${outcome.spec.label} ===`,
    `=== COMMAND: ${outcome.spec.command} ===`,
    `=== CWD: ${outcome.spec.cwd} ===`,
    `=== EXIT CODE: ${outcome.exitCode ?? 'null'} (killed=${outcome.killed}, durationMs=${outcome.durationMs}) ===`,
    '',
    '=== STDOUT ===',
    outcome.stdout,
    '',
    '=== STDERR ===',
    outcome.stderr,
    '',
  ].join('\n');
}

/**
 * Run `config.oracle.captureCommand` in `config.source.path` before migration
 * to capture golden fixtures/vectors into `AAMF_ORACLE_DIR`.
 *
 * Throws {@link MigrationError} (Phase 1) if the command fails.
 */
export async function runOracleCapture(
  ctx: MigrationFlowContext,
  signal: AbortSignal = ctx.signal,
): Promise<PhaseResult | undefined> {
  const command = ctx.config.oracle?.captureCommand;
  if (!command) return undefined;

  const start = Date.now();
  const { oracleDir, oracleLogDir } = getOraclePaths(ctx);
  await ensureDir(oracleDir);
  await ensureDir(oracleLogDir);

  const resolvedPath = ctx.launcher.getResolvedPath()
    ?? await resolveCommandPath(ctx.config.environment);
  const env = buildOracleEnv(ctx, oracleDir, resolvedPath);
  const timeout = resolveOracleTimeout(ctx);

  ctx.logger.info(`Running oracle capture command in ${ctx.config.source.path}: ${command}`);
  const outcome = await executeOracleCommand(
    { label: 'capture', command, cwd: ctx.config.source.path },
    env,
    timeout,
    signal,
  );

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = join(oracleLogDir, `capture-${timestamp}.log`);
  await atomicWrite(logPath, formatOutcomeLogSection(outcome));

  if (!outcome.passed) {
    const errorMessage = `${outcome.error}. See full output: ${logPath}`;
    ctx.logger.error(errorMessage);
    const failResult: PhaseResult = {
      phase: PHASE.TASK_GRAPH,
      name: 'Task Graph Construction',
      success: false,
      duration: Date.now() - start,
      outputPath: logPath,
      error: errorMessage,
      exitCode: outcome.exitCode ?? undefined,
      stderr: outcome.stderr || undefined,
    };
    assertPhaseSuccess(failResult);
    return failResult; // unreachable
  }

  ctx.logger.info(`Oracle capture succeeded (log: ${logPath})`);
  return {
    phase: PHASE.TASK_GRAPH,
    name: 'Task Graph Construction',
    success: true,
    duration: Date.now() - start,
    outputPath: logPath,
  };
}

/**
 * Run configured `oracle.verifyCommand` (in `target.outputPath`) and/or
 * `oracle.differentialCommand` (in `projectRoot`), writing full output and
 * diff logs under `logs/commands/oracle/`.
 */
export async function runOracleVerify(
  ctx: MigrationFlowContext,
  signal: AbortSignal = ctx.signal,
): Promise<OracleVerifyResult> {
  const oracle = ctx.config.oracle;
  if (!oracle?.verifyCommand && !oracle?.differentialCommand) {
    return { passed: true };
  }

  const { oracleDir, oracleLogDir } = getOraclePaths(ctx);
  await ensureDir(oracleDir);
  await ensureDir(oracleLogDir);

  const resolvedPath = ctx.launcher.getResolvedPath()
    ?? await resolveCommandPath(ctx.config.environment);
  const env = buildOracleEnv(ctx, oracleDir, resolvedPath);
  const timeout = resolveOracleTimeout(ctx);

  const specs: OracleCommandSpec[] = [];
  if (oracle.verifyCommand) {
    specs.push({
      label: 'verify',
      command: oracle.verifyCommand,
      cwd: ctx.config.target.outputPath,
    });
  }
  if (oracle.differentialCommand) {
    specs.push({
      label: 'differential',
      command: oracle.differentialCommand,
      cwd: ctx.projectRoot,
    });
  }

  const outcomes: OracleCommandOutcome[] = [];
  for (const spec of specs) {
    ctx.logger.info(`Running oracle ${spec.label} command in ${spec.cwd}: ${spec.command}`);
    const outcome = await executeOracleCommand(spec, env, timeout, signal);
    outcomes.push(outcome);
  }

  const failedOutcomes = outcomes.filter(outcome => !outcome.passed);
  const diffParts = failedOutcomes.map(outcome => {
    const summary = summarizeOracleDiff(outcome.stdout, outcome.stderr);
    return `[${outcome.spec.label}] ${outcome.error}\n${summary}`;
  });
  const diffSummary = diffParts.length > 0 ? diffParts.join('\n\n') : undefined;

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = join(oracleLogDir, `verify-${timestamp}.log`);
  const logSections = outcomes.map(formatOutcomeLogSection);
  if (diffSummary) {
    logSections.push(`=== DIFF SUMMARY ===\n${diffSummary}\n`);
  }
  await atomicWrite(logPath, logSections.join('\n'));

  if (failedOutcomes.length === 0) {
    ctx.logger.info(`Oracle verification passed (log: ${logPath})`);
    return { passed: true, outputPath: logPath };
  }

  const error = `${failedOutcomes.map(o => o.error).join('; ')}. See full output: ${logPath}`;
  ctx.logger.error(error);
  return {
    passed: false,
    outputPath: logPath,
    error,
    diffSummary,
  };
}

/**
 * Run oracle verification and, on failure, invoke `parity-failure-resolver`
 * up to `options.maxRetriesPerTask` times with the exact oracle diff log and
 * re-verify. Throws {@link MigrationError} (Phase 5) if still failing.
 */
export async function runOracleVerifyWithRecovery(
  ctx: MigrationFlowContext,
  signal: AbortSignal = ctx.signal,
  completionRef?: import('./target-change-set.js').TransactionCompletionRef,
): Promise<OracleVerifyResult> {
  const start = Date.now();
  let verifyResult = await runOracleVerify(ctx, signal);
  if (verifyResult.passed) return verifyResult;

  const maxAttempts = ctx.config.options.maxRetriesPerTask;
  const priorAttempts: PriorRecoveryAttempt[] = [];
  const oracleScope = 'phase-5-oracle-recovery';
  await ctx.targetChanges.begin(oracleScope, completionRef ? { completionRef } : undefined);

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const failureSummary = verifyResult.diffSummary ?? verifyResult.error ?? 'Oracle verification failed';
      ctx.logger.warn(
        `Oracle verification failed; invoking parity-failure-resolver ` +
        `(attempt ${attempt}/${maxAttempts})`,
      );

      await recordRetryTarget(ctx, {
        scope: 'parity',
        attempt,
        maxAttempts,
        taskId: 'oracle-verify',
        check: 'oracle',
        summary: failureSummary,
      });

      const remediation = buildRemediationContext({
        failureKind: 'oracle',
        failureSummary,
        taskId: 'oracle-verify',
        check: 'oracle',
        artifactPaths: [
          ...(verifyResult.outputPath ? [verifyResult.outputPath] : []),
          ctx.config.source.path,
          ctx.config.target.outputPath,
        ],
        expectedSuccessCondition: 'Configured oracle verifyCommand and differentialCommand exit 0 with matching output',
      });
      if (priorAttempts.length > 0) {
        remediation.priorAttempts = [...priorAttempts];
      }

      const recoveryCtx = await ctx.contextBuilder.buildContext(
        'parity-failure-resolver',
        PHASE.FINAL_PARITY,
        'oracle-verify',
        {
          failureReport: verifyResult.outputPath ?? verifyResult.error,
          failureType: 'oracle',
          sourceFiles: [ctx.config.source.path],
          targetFiles: [ctx.config.target.outputPath],
          attemptNumber: attempt,
          remediationContext: toAgentRemediationContext(remediation),
        },
      );
      const recoveryInv = buildInvocation(
        ctx,
        'parity-failure-resolver',
        recoveryCtx,
        PHASE.FINAL_PARITY,
        'oracle-verify',
      );
      const recoveryResult = await launchAgentWithInfraRetry(ctx, recoveryInv, signal);
      recordTokens(ctx, recoveryResult, PHASE.FINAL_PARITY);

      priorAttempts.push({
        attempt,
        issueCount: 1,
        unresolvedIssues: [failureSummary.slice(0, 240)],
      });

      if (!recoveryResult.success) {
        ctx.logger.warn(
          `parity-failure-resolver failed during oracle recovery attempt ${attempt}/${maxAttempts}: ` +
          `${recoveryResult.error ?? 'unknown error'}`,
        );
        continue;
      }

      verifyResult = await runOracleVerify(ctx, signal);
      if (verifyResult.passed) {
        await finalizePhaseTransaction(
          ctx,
          oracleScope,
          PHASE.FINAL_PARITY,
          'oracle verification fixes',
          undefined,
          completionRef,
        );
        ctx.logger.info(`Oracle verification recovered on attempt ${attempt}/${maxAttempts}`);
        return verifyResult;
      }
    }

    await rollbackPhaseCandidate(ctx, oracleScope, PHASE.FINAL_PARITY, { onlyIfPending: true });
    const failResult: PhaseResult = {
      phase: PHASE.FINAL_PARITY,
      name: 'Final Parity Verification',
      success: false,
      duration: Date.now() - start,
      outputPath: verifyResult.outputPath,
      error: `Oracle verification failed after ${maxAttempts} recovery attempt(s): ${verifyResult.error ?? 'mismatch'}`,
      stderr: verifyResult.diffSummary,
    };
    assertPhaseSuccess(failResult);
  } catch (error) {
    await rollbackPhaseCandidate(ctx, oracleScope, PHASE.FINAL_PARITY, { onlyIfPending: true });
    throw error;
  }
  return verifyResult; // unreachable
}
