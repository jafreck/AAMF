/**
 * Executable differential, policy, unit-milestone & golden oracle execution and recovery.
 *
 * Grounds migration parity in real legacy-vs-target execution:
 *   - Phase 1 (`runOracleCapture`): runs `oracle.captureCommand` in `source.path`
 *     before migration to capture golden fixtures/vectors.
 *   - Phase 4 (`runUnitOracleVerify` / `runUnitOracleVerifyWithRecovery`): runs
 *     `oracle.unitVerifyCommands[unitId]` (and `oracle.policyCommand` if set) in
 *     `target.outputPath` when all tasks for a compilation unit complete.
 *   - Phase 5 & post-Phase-7 (`runOracleVerify` / `runOracleVerifyWithRecovery`):
 *     runs `oracle.policyCommand` and `oracle.verifyCommand` in `target.outputPath`
 *     and/or `oracle.differentialCommand` in `projectRoot`, invoking
 *     `parity-failure-resolver` on mismatches and re-verifying build/lint/test
 *     gates before accepting any recovery transaction.
 */

import { join } from 'node:path';
import type { AgentResult, MigrationTask, PhaseResult, PriorRecoveryAttempt } from '../agents/types.js';
import { toAgentRemediationContext } from '../agents/types.js';
import type { MigrationConfig } from '../config/schema.js';
import type { MigrationFlowContext } from '../flow/context.js';
import { PHASE, type PhaseId } from '../flow/phases.js';
import {
  MigrationError,
  assertBudgetAvailable,
  assertPhaseSuccess,
  buildInvocation,
  buildRemediationContext,
  finalizePhaseTransaction,
  getRuntimeTimeout,
  launchAgentWithInfraRetry,
  recordRetryTarget,
  resolveIndexedTargetFiles,
  rollbackPhaseCandidate,
  runPhaseVerificationGates,
  updateTargetIndex,
} from '../flow/steps/shared.js';
import { syncTransactionAddedTargetModules } from '../languages/index.js';
import { atomicWrite, ensureDir } from '../util/fs.js';
import { resolveCommandPath } from '../util/process.js';
import { runTargetCommand } from './run-target-command.js';
import type { TransactionCompletionRef } from './target-change-set.js';

export interface OracleVerifyResult {
  passed: boolean;
  outputPath?: string;
  error?: string;
  diffSummary?: string;
}

export interface OracleVerifyRecoveryOptions {
  phase?: PhaseId;
  phaseName?: string;
  scopeId?: string;
  taskId?: string;
}

export interface UnitOracleRecoveryOptions {
  /** Tasks belonging to the completed compilation unit (for remediation context scoping). */
  tasks?: readonly MigrationTask[];
  /** Post-recovery deterministic verification gate hook run inside the active Phase 4 transaction. */
  revalidateAfterFix?: () => Promise<void>;
}

/** Return true when any whole-target oracle verification command is configured. */
export function hasOracleVerification(oracle: MigrationConfig['oracle']): boolean {
  return Boolean(
    oracle?.policyCommand ||
    oracle?.verifyCommand ||
    oracle?.differentialCommand,
  );
}

interface OracleCommandSpec {
  label: 'capture' | 'policy' | 'verify' | 'differential' | 'unit-verify';
  command: string;
  cwd: string;
  unitId?: string;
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
  const commandTimeout = ctx.config.execution.commandTimeout;
  return commandTimeout > 0 ? commandTimeout : getRuntimeTimeout(ctx);
}

function buildOracleEnv(
  ctx: MigrationFlowContext,
  oracleDir: string,
  resolvedPath?: string,
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(resolvedPath ? { PATH: resolvedPath } : {}),
    AAMF_SOURCE_PATH: ctx.config.source.path,
    AAMF_TARGET_PATH: ctx.config.target.outputPath,
    AAMF_ORACLE_DIR: oracleDir,
    ...extraEnv,
  };
}

function extractResolverMetadata(
  result: AgentResult,
): { strategyApplied?: string; resolverNotes?: string } {
  const structured = result.extensions.structuredOutput as Record<string, unknown> | undefined;
  const strategyApplied = typeof structured?.['strategyApplied'] === 'string' && structured['strategyApplied'].trim().length > 0
    ? structured['strategyApplied'].trim()
    : undefined;
  const resolverNotes = typeof structured?.['notes'] === 'string' && structured['notes'].trim().length > 0
    ? structured['notes'].trim()
    : undefined;
  return {
    ...(strategyApplied ? { strategyApplied } : {}),
    ...(resolverNotes ? { resolverNotes } : {}),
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
  ctx: MigrationFlowContext,
  spec: OracleCommandSpec,
  env: NodeJS.ProcessEnv,
  timeout: number,
  signal: AbortSignal,
): Promise<OracleCommandOutcome> {
  const start = Date.now();
  try {
    const result = await runTargetCommand(ctx.nativeConfinement, ctx.config.target.outputPath, 'sh', ['-c', spec.command], {
      cwd: spec.cwd,
      timeout,
      signal,
      env,
    }, spec.label === 'capture' && env.AAMF_ORACLE_DIR ? [env.AAMF_ORACLE_DIR] : undefined);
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
    ctx,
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
 * Run configured `oracle.policyCommand` (in `target.outputPath`),
 * `oracle.verifyCommand` (in `target.outputPath`), and/or
 * `oracle.differentialCommand` (in `projectRoot`), writing full output and
 * diff logs under `logs/commands/oracle/`.
 */
export async function runOracleVerify(
  ctx: MigrationFlowContext,
  signal: AbortSignal = ctx.signal,
): Promise<OracleVerifyResult> {
  const oracle = ctx.config.oracle;
  if (!hasOracleVerification(oracle)) {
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
  if (oracle?.policyCommand) {
    specs.push({
      label: 'policy',
      command: oracle.policyCommand,
      cwd: ctx.config.target.outputPath,
    });
  }
  if (oracle?.verifyCommand) {
    specs.push({
      label: 'verify',
      command: oracle.verifyCommand,
      cwd: ctx.config.target.outputPath,
    });
  }
  if (oracle?.differentialCommand) {
    specs.push({
      label: 'differential',
      command: oracle.differentialCommand,
      cwd: ctx.projectRoot,
    });
  }

  const outcomes: OracleCommandOutcome[] = [];
  for (const spec of specs) {
    if (signal.aborted) {
      return {
        passed: false,
        error: `oracle ${spec.label} cancelled before execution`,
      };
    }
    ctx.logger.info(`Running oracle ${spec.label} command in ${spec.cwd}: ${spec.command}`);
    const outcome = await executeOracleCommand(ctx, spec, env, timeout, signal);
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
 * Run configured `oracle.unitVerifyCommands[unitId]` (plus `oracle.policyCommand`
 * when configured) in `target.outputPath` with `AAMF_UNIT_ID=<unitId>`.
 *
 * Returns `{ passed: true }` immediately when no unit oracle command is
 * configured for `unitId`.
 */
export async function runUnitOracleVerify(
  ctx: MigrationFlowContext,
  unitId: string,
  signal: AbortSignal = ctx.signal,
): Promise<OracleVerifyResult> {
  const oracle = ctx.config.oracle;
  const unitCommand = oracle?.unitVerifyCommands?.[unitId];
  if (!unitCommand) {
    return { passed: true };
  }

  const { oracleDir, oracleLogDir } = getOraclePaths(ctx);
  await ensureDir(oracleDir);
  await ensureDir(oracleLogDir);

  const resolvedPath = ctx.launcher.getResolvedPath()
    ?? await resolveCommandPath(ctx.config.environment);
  const env = buildOracleEnv(ctx, oracleDir, resolvedPath, { AAMF_UNIT_ID: unitId });
  const timeout = resolveOracleTimeout(ctx);

  const specs: OracleCommandSpec[] = [];
  if (oracle.policyCommand) {
    specs.push({
      label: 'policy',
      command: oracle.policyCommand,
      cwd: ctx.config.target.outputPath,
      unitId,
    });
  }
  specs.push({
    label: 'unit-verify',
    command: unitCommand,
    cwd: ctx.config.target.outputPath,
    unitId,
  });

  const outcomes: OracleCommandOutcome[] = [];
  for (const spec of specs) {
    if (signal.aborted) {
      return {
        passed: false,
        error: `oracle ${spec.label} cancelled before execution (unit: ${unitId})`,
      };
    }
    ctx.logger.info(
      `Running oracle ${spec.label} command for unit "${unitId}" in ${spec.cwd}: ${spec.command}`,
    );
    const outcome = await executeOracleCommand(ctx, spec, env, timeout, signal);
    outcomes.push(outcome);
  }

  const failedOutcomes = outcomes.filter(outcome => !outcome.passed);
  const diffParts = failedOutcomes.map(outcome => {
    const summary = summarizeOracleDiff(outcome.stdout, outcome.stderr);
    return `[${outcome.spec.label}:${unitId}] ${outcome.error}\n${summary}`;
  });
  const diffSummary = diffParts.length > 0 ? diffParts.join('\n\n') : undefined;

  const safeUnitId = unitId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = join(oracleLogDir, `unit-${safeUnitId}-${timestamp}.log`);
  const logSections = outcomes.map(formatOutcomeLogSection);
  if (diffSummary) {
    logSections.push(`=== DIFF SUMMARY ===\n${diffSummary}\n`);
  }
  await atomicWrite(logPath, logSections.join('\n'));

  if (failedOutcomes.length === 0) {
    ctx.logger.info(`Unit oracle verification passed for "${unitId}" (log: ${logPath})`);
    return { passed: true, outputPath: logPath };
  }

  const error = `${failedOutcomes.map(o => o.error).join('; ')} (unit: ${unitId}). See full output: ${logPath}`;
  ctx.logger.error(error);
  return {
    passed: false,
    outputPath: logPath,
    error,
    diffSummary,
  };
}

/**
 * Run compilation-unit oracle verification inside an active Phase 4 transaction
 * with bounded `parity-failure-resolver` recovery.
 *
 * The caller owns the Phase 4 transaction and is responsible for rolling it back
 * if this function throws {@link MigrationError}.
 */
export async function runUnitOracleVerifyWithRecovery(
  ctx: MigrationFlowContext,
  unitId: string,
  signal: AbortSignal = ctx.signal,
  options?: UnitOracleRecoveryOptions,
): Promise<OracleVerifyResult> {
  const start = Date.now();
  let verifyResult = await runUnitOracleVerify(ctx, unitId, signal);
  if (verifyResult.passed) return verifyResult;

  const maxAttempts = ctx.config.execution.maxRetriesPerTask;
  const priorAttempts: PriorRecoveryAttempt[] = [];
  const unitTaskId = `unit-oracle-${unitId}`;
  const unitSourceFiles = options?.tasks && options.tasks.length > 0
    ? [...new Set(options.tasks.flatMap(t => t.sourceFiles))]
    : [ctx.config.source.path];
  const unitTargetFiles = options?.tasks && options.tasks.length > 0
    ? [...new Set(options.tasks.flatMap(t => t.targetFiles))]
    : [ctx.config.target.outputPath];

  let failureKind = 'oracle';
  let checkLabel = `unit-oracle:${unitId}`;
  let failureReport: string | undefined = verifyResult.outputPath ?? verifyResult.error;
  let failureSummary = verifyResult.diffSummary ?? verifyResult.error ?? `Unit oracle verification failed for ${unitId}`;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    assertBudgetAvailable(
      ctx,
      PHASE.MIGRATION,
      'Iterative Migration',
      `unit oracle recovery for ${unitId} (attempt ${attempt}/${maxAttempts})`,
    );
    ctx.logger.warn(
      `Unit oracle verification failed for "${unitId}"; invoking parity-failure-resolver ` +
      `(attempt ${attempt}/${maxAttempts})`,
    );

    await recordRetryTarget(ctx, {
      scope: 'parity',
      attempt,
      maxAttempts,
      taskId: unitTaskId,
      check: checkLabel,
      summary: failureSummary,
    });

    const remediation = buildRemediationContext({
      failureKind,
      failureSummary,
      taskId: unitTaskId,
      check: checkLabel,
      artifactPaths: [
        ...(verifyResult.outputPath ? [verifyResult.outputPath] : []),
        ...unitSourceFiles,
        ...unitTargetFiles,
      ],
      expectedSuccessCondition:
        `Unit oracle for compilation unit "${unitId}" (and post-recovery build/lint/test checks) exit 0`,
    });
    if (priorAttempts.length > 0) {
      remediation.priorAttempts = [...priorAttempts];
    }

    const recoveryCtx = await ctx.contextBuilder.buildContext(
      'parity-failure-resolver',
      PHASE.MIGRATION,
      unitTaskId,
      {
        failureReport,
        failureType: 'oracle',
        compilationUnit: unitId,
        sourceFiles: unitSourceFiles,
        targetFiles: unitTargetFiles,
        attemptNumber: attempt,
        remediationContext: toAgentRemediationContext(remediation),
      },
    );
    const recoveryInv = buildInvocation(
      ctx,
      'parity-failure-resolver',
      recoveryCtx,
      PHASE.MIGRATION,
      unitTaskId,
    );
    recoveryInv.extensions = {
      ...recoveryInv.extensions,
      attemptNumber: attempt,
      maxAttempts,
      invocationReason: 'parity-recovery',
    };
    const preAttemptTree = ctx.targetChanges
      ? await ctx.targetChanges.captureSnapshotTree()
      : undefined;
    const recoveryResult = await launchAgentWithInfraRetry(ctx, recoveryInv, signal);
    const { strategyApplied, resolverNotes } = extractResolverMetadata(recoveryResult);

    priorAttempts.push({
      attempt,
      issueCount: 1,
      unresolvedIssues: [failureSummary.slice(0, 240)],
      ...(strategyApplied ? { strategyApplied } : {}),
      ...(resolverNotes ? { resolverNotes } : {}),
    });

    if (!recoveryResult.success) {
      if (preAttemptTree && ctx.targetChanges) {
        await ctx.targetChanges.restoreSnapshotTree(preAttemptTree);
      }
      ctx.logger.warn(
        `parity-failure-resolver failed during unit oracle recovery for "${unitId}" ` +
        `attempt ${attempt}/${maxAttempts}: ${recoveryResult.error ?? 'unknown error'}`,
      );
      continue;
    }

    await syncTransactionAddedTargetModules(
      ctx.config.target.language,
      ctx.config.target.outputPath,
      ctx.targetChanges,
      ctx.logger,
      ctx.config.languages,
    );

    // Re-build / lint / test the target BEFORE re-running the unit oracle so compiled
    // languages (Rust, TypeScript, C#, Go, C++) execute freshly built artifacts and
    // broken resolver patches fail fast on verification gates.
    if (options?.revalidateAfterFix) {
      try {
        await options.revalidateAfterFix();
      } catch (gateError) {
        if (gateError instanceof MigrationError) {
          const gateSummary = gateError.result.error ?? gateError.message;
          ctx.logger.warn(
            `Unit oracle recovery for "${unitId}" failed post-recovery validation on ` +
            `attempt ${attempt}/${maxAttempts}: ${gateSummary}`,
          );
          verifyResult = {
            passed: false,
            outputPath: gateError.result.outputPath ?? verifyResult.outputPath,
            error: gateSummary,
            diffSummary: gateSummary,
          };
          failureKind = 'verification-gate';
          checkLabel = 'verification-gate';
          failureReport = gateError.result.outputPath ?? gateSummary;
          failureSummary = gateSummary;
          continue;
        }
        throw gateError;
      }
    }

    verifyResult = await runUnitOracleVerify(ctx, unitId, signal);
    if (!verifyResult.passed) {
      failureKind = 'oracle';
      checkLabel = `unit-oracle:${unitId}`;
      failureReport = verifyResult.outputPath ?? verifyResult.error;
      failureSummary = verifyResult.diffSummary ?? verifyResult.error ?? `Unit oracle verification failed for ${unitId}`;
      continue;
    }

    ctx.logger.info(
      `Unit oracle verification for "${unitId}" recovered on attempt ${attempt}/${maxAttempts}`,
    );
    return verifyResult;
  }

  const failResult: PhaseResult = {
    phase: PHASE.MIGRATION,
    name: 'Iterative Migration',
    success: false,
    duration: Date.now() - start,
    outputPath: verifyResult.outputPath,
    error: `Unit oracle verification for "${unitId}" failed after ${maxAttempts} recovery attempt(s): ${verifyResult.error ?? 'mismatch'}`,
    stderr: verifyResult.diffSummary,
  };
  assertPhaseSuccess(failResult);
  return verifyResult; // unreachable
}

/**
 * Run oracle verification and, on failure, invoke `parity-failure-resolver`
 * up to `execution.maxRetriesPerTask` times with the exact oracle diff log,
 * re-verify BOTH the oracle and mandatory target build/lint/test gates before
 * accepting the recovery transaction. Throws {@link MigrationError} if still failing.
 */
export async function runOracleVerifyWithRecovery(
  ctx: MigrationFlowContext,
  signal: AbortSignal = ctx.signal,
  completionRef?: TransactionCompletionRef,
  options?: OracleVerifyRecoveryOptions,
): Promise<OracleVerifyResult> {
  const start = Date.now();
  const phase: PhaseId = options?.phase ?? PHASE.FINAL_PARITY;
  const phaseName = options?.phaseName
    ?? (phase === PHASE.IDIOMATIC ? 'Idiomatic Refactor' : 'Final Parity Verification');
  const oracleScope = options?.scopeId
    ?? (phase === PHASE.IDIOMATIC ? 'phase-7-oracle-recovery' : 'phase-5-oracle-recovery');
  const oracleTopLevelNodeId = phase === PHASE.IDIOMATIC
    ? 'post-refactor-oracle-verify'
    : 'oracle-verify';
  const taskId = options?.taskId
    ?? (phase === PHASE.IDIOMATIC ? 'post-refactor-oracle-verify' : 'oracle-verify');

  let verifyResult = await runOracleVerify(ctx, signal);
  if (verifyResult.passed) return verifyResult;

  const maxAttempts = ctx.config.execution.maxRetriesPerTask;
  const priorAttempts: PriorRecoveryAttempt[] = [];
  await ctx.targetChanges.begin(oracleScope, completionRef ? { completionRef } : undefined);

  let failureKind = 'oracle';
  let checkLabel = 'oracle';
  let failureReport: string | undefined = verifyResult.outputPath ?? verifyResult.error;
  let failureSummary = verifyResult.diffSummary ?? verifyResult.error ?? 'Oracle verification failed';

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      assertBudgetAvailable(
        ctx,
        phase,
        phaseName,
        `${taskId} recovery (attempt ${attempt}/${maxAttempts})`,
      );
      ctx.logger.warn(
        `Oracle verification failed; invoking parity-failure-resolver ` +
        `(attempt ${attempt}/${maxAttempts})`,
      );

      await recordRetryTarget(ctx, {
        scope: 'parity',
        attempt,
        maxAttempts,
        taskId,
        check: checkLabel,
        summary: failureSummary,
      });

      const remediation = buildRemediationContext({
        failureKind,
        failureSummary,
        taskId,
        check: checkLabel,
        artifactPaths: [
          ...(verifyResult.outputPath ? [verifyResult.outputPath] : []),
          ctx.config.source.path,
          ctx.config.target.outputPath,
        ],
        expectedSuccessCondition:
          'Configured oracle policyCommand, verifyCommand, differentialCommand, and target build/lint/test gates all exit 0',
      });
      if (priorAttempts.length > 0) {
        remediation.priorAttempts = [...priorAttempts];
      }

      const recoveryCtx = await ctx.contextBuilder.buildContext(
        'parity-failure-resolver',
        phase,
        taskId,
        {
          failureReport,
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
        phase,
        taskId,
      );
      recoveryInv.extensions = {
        ...recoveryInv.extensions,
        attemptNumber: attempt,
        maxAttempts,
        invocationReason: 'parity-recovery',
      };
      const preAttemptTree = await ctx.targetChanges.captureSnapshotTree();
      const recoveryResult = await launchAgentWithInfraRetry(ctx, recoveryInv, signal);
      const { strategyApplied, resolverNotes } = extractResolverMetadata(recoveryResult);

      priorAttempts.push({
        attempt,
        issueCount: 1,
        unresolvedIssues: [failureSummary.slice(0, 240)],
        ...(strategyApplied ? { strategyApplied } : {}),
        ...(resolverNotes ? { resolverNotes } : {}),
      });

      if (!recoveryResult.success) {
        await ctx.targetChanges.restoreSnapshotTree(preAttemptTree);
        ctx.logger.warn(
          `parity-failure-resolver failed during oracle recovery attempt ${attempt}/${maxAttempts}: ` +
          `${recoveryResult.error ?? 'unknown error'}`,
        );
        continue;
      }

      await syncTransactionAddedTargetModules(
        ctx.config.target.language,
        ctx.config.target.outputPath,
        ctx.targetChanges,
        ctx.logger,
        ctx.config.languages,
      );

      // Run build/lint/test gates BEFORE re-running the oracle so compiled targets
      // rebuild freshly edited sources and broken resolver patches fail fast.
      try {
        await runPhaseVerificationGates(
          ctx,
          phase,
          phaseName,
          oracleScope,
          signal,
          { includeFormat: true },
        );
      } catch (gateError) {
        if (gateError instanceof MigrationError) {
          const gateSummary = gateError.result.error ?? gateError.message;
          ctx.logger.warn(
            `Oracle recovery failed post-recovery verification gate on attempt ${attempt}/${maxAttempts}: ` +
            `${gateSummary}`,
          );
          verifyResult = {
            passed: false,
            outputPath: gateError.result.outputPath ?? verifyResult.outputPath,
            error: gateSummary,
            diffSummary: gateSummary,
          };
          failureKind = 'verification-gate';
          checkLabel = 'verification-gate';
          failureReport = gateError.result.outputPath ?? gateSummary;
          failureSummary = gateSummary;
          continue;
        }
        throw gateError;
      }

      verifyResult = await runOracleVerify(ctx, signal);
      if (!verifyResult.passed) {
        failureKind = 'oracle';
        checkLabel = 'oracle';
        failureReport = verifyResult.outputPath ?? verifyResult.error;
        failureSummary = verifyResult.diffSummary ?? verifyResult.error ?? 'Oracle verification failed';
        continue;
      }

      await finalizePhaseTransaction(
        ctx,
        oracleScope,
        phase,
        phase === PHASE.IDIOMATIC
          ? 'post-refactor oracle verification fixes'
          : 'oracle verification fixes',
        async (accepted) => {
          const indexedFiles = resolveIndexedTargetFiles(ctx, accepted.changedPaths);
          await updateTargetIndex(ctx, indexedFiles, `Target index update (${oracleScope})`);
        },
        completionRef,
      );
      ctx.logger.info(`Oracle verification recovered on attempt ${attempt}/${maxAttempts}`);
      return verifyResult;
    }

    await rollbackPhaseCandidate(ctx, oracleScope, phase, {
      onlyIfPending: true,
      topLevelNodeId: oracleTopLevelNodeId,
    });
    const failResult: PhaseResult = {
      phase,
      name: phaseName,
      success: false,
      duration: Date.now() - start,
      outputPath: verifyResult.outputPath,
      error: `Oracle verification failed after ${maxAttempts} recovery attempt(s): ${verifyResult.error ?? 'mismatch'}`,
      stderr: verifyResult.diffSummary,
    };
    assertPhaseSuccess(failResult);
  } catch (error) {
    await rollbackPhaseCandidate(ctx, oracleScope, phase, {
      onlyIfPending: true,
      topLevelNodeId: oracleTopLevelNodeId,
    });
    throw error;
  }
  return verifyResult; // unreachable
}
