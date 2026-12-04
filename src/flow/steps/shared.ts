/**
 * Shared helpers for runtime-owned migration flow steps.
 *
 * Re-exports domain-specific helpers from model-routing, git-automation,
 * command-runner, and parity-helpers alongside shared phase assertions,
 * budget gating, quality-gate policy, and checkpoint cursor helpers.
 */

import { join, resolve } from 'node:path';
import type { AgentInvocation, AgentResult, CompilationUnit, MigrationTask, PhaseResult } from '../../agents/types.js';
import type { MigrationFlowContext, QualityGateMode } from '../context.js';
import type { PhaseId } from '../phases.js';
import { nodeIdToPhase } from '../phase-registry.js';
import { ParallelExecutor } from '../../execution/parallel-executor.js';
import { fileExists, readJson } from '../../util/fs.js';
import { runCommand } from './command-runner.js';
import { launchAgentWithEvents } from './model-routing.js';

export {
  AVG_TOKENS_PER_TASK,
  RETRY_OVERHEAD_MULTIPLIER,
  RoutingBudgetTracker,
  computeEscalationIncrementalCost,
  getConfiguredRuntimeModel,
  getRuntimeTimeout,
  getPhaseTimeout,
  getFailureRecoveryModel,
  getDefaultRoutingModel,
  isTransientModelFailure,
  selectModelForInvocation,
  selectEffortForInvocation,
  selectContextForInvocation,
  applyRoutingCaps,
  buildInvocation,
  launchAgentWithEvents,
  launchAgentWithInfraRetry,
  recordTokens,
} from './model-routing.js';

export {
  GitPublicationError,
  assertValidGitConfiguration,
  isGitAutomationEnabled,
  ensureGitRepositoryReady,
  publishAcceptedTransaction,
  finalizeAcceptedTransaction,
  finalizePhaseTransaction,
  finalizeTaskTransaction,
  finalizeEpochTransaction,
} from './git-automation.js';

export {
  classifyError,
  type ClassifyErrorOptions,
  runCommand,
  runCommandWithRecovery,
} from './command-runner.js';

export {
  TerminalExhaustionError,
  normalizeFailureSummary,
  buildRemediationContext,
  taskScopePayload,
  recordRetryTarget,
  raiseTerminalExhaustion,
  storeParityResult,
  checkParityResult,
  hasNonMinorParityIssues,
  getParityIssueSummary,
  resolverReducedScope,
} from './parity-helpers.js';

// ─── Phase Assertions ──────────────────────────────────────────────────

/** Error thrown when a critical phase fails. */
export class MigrationError extends Error {
  constructor(
    public readonly phaseId: number,
    public readonly phaseName: string,
    public readonly result: PhaseResult,
  ) {
    super(`Phase ${phaseId} (${phaseName}) failed: ${result.error ?? 'unknown error'}`);
    this.name = 'MigrationError';
  }
}

/** Error thrown when token budget exhaustion halts execution. Never absorbed by task quarantine. */
export class BudgetExceededError extends MigrationError {
  constructor(phaseId: number, phaseName: string, result: PhaseResult) {
    super(phaseId, phaseName, result);
    this.name = 'BudgetExceededError';
  }
}

/**
 * Assert that a phase result is successful, throwing a {@link MigrationError}
 * if it is not.  Every phase is critical — a failure halts the flow.
 */
export function assertPhaseSuccess(result: PhaseResult): void {
  if (!result.success) {
    throw new MigrationError(result.phase, result.name, result);
  }
}

/**
 * Run mandatory deterministic build/lint/test gates (plus optional best-effort
 * format) for Phases 5–7 before promoting changes.
 */
export async function runPhaseVerificationGates(
  ctx: MigrationFlowContext,
  phase: PhaseId,
  phaseName: string,
  taskId: string,
  signal: AbortSignal,
  options?: { includeFormat?: boolean },
): Promise<void> {
  if (options?.includeFormat && ctx.config.target.formatCommand) {
    const fmt = await runCommand(ctx, 'format', ctx.config.target.formatCommand, taskId, signal);
    if (!fmt.success) {
      ctx.logger.warn(`Phase ${phase} format failed: ${fmt.error ?? 'unknown'}`);
    }
  }
  const checks: Array<{ label: 'build' | 'lint' | 'test'; command?: string }> = [
    { label: 'build', command: ctx.config.target.buildCommand },
    { label: 'lint', command: ctx.config.target.lintCommand },
    { label: 'test', command: ctx.config.target.testCommand },
  ];
  for (const check of checks) {
    if (!check.command) continue;
    const result = await runCommand(ctx, check.label, check.command, taskId, signal);
    if (!result.success) {
      assertPhaseSuccess({
        phase,
        name: phaseName,
        success: false,
        duration: 0,
        outputPath: result.logPath,
        error: `Phase ${phase} ${check.label} gate failed: ${result.error ?? 'unknown'}`,
        stderr: result.rawError,
      });
    }
  }
}

/** Load persisted compilation units from `artifacts/planning/compilation-units.json`. */
export async function loadCompilationUnits(ctx: MigrationFlowContext): Promise<CompilationUnit[]> {
  const cuPath = join(ctx.paths.artifactsPlanningDir, 'compilation-units.json');
  if (!(await fileExists(cuPath))) return [];
  try {
    const parsed = await readJson<unknown>(cuPath);
    return Array.isArray(parsed) ? (parsed as CompilationUnit[]) : [];
  } catch {
    return [];
  }
}

/**
 * Stop target KB server (if running), roll back a pending target change set,
 * invalidate the target index, and invalidate checkpoint execution from `phase`.
 */
export async function rollbackPhaseCandidate(
  ctx: MigrationFlowContext,
  scopeId: string,
  phase: PhaseId,
  options?: {
    onlyIfPending?: boolean;
    stopTargetKbServer?: boolean;
    subflowKey?: string;
    executionPrefix?: string;
    topLevelNodeId?: string;
  },
): Promise<void> {
  const entry = await ctx.targetChanges.getJournalEntry(scopeId);
  if (!entry || entry.status !== 'active') return;
  if (options?.stopTargetKbServer !== false && ctx.targetKbServer) {
    await ctx.targetKbServer.stop();
    ctx.targetKbServer = undefined;
  }
  await ctx.targetChanges.rollback(scopeId);
  if (ctx.targetIndexer) await ctx.targetIndexer.invalidate();
  if (options?.subflowKey || options?.topLevelNodeId) {
    await ctx.checkpoint.invalidateExecutionScope(
      {
        ownerPhase: phase,
        subflowKey: options.subflowKey,
        executionPrefix: options.executionPrefix,
        topLevelNodeId: options.topLevelNodeId,
      },
      nodeIdToPhase,
    );
  } else {
    await ctx.checkpoint.invalidateExecutionFromPhase(phase, nodeIdToPhase);
  }
}

/**
 * Resolve shadow-Git accepted relative `changedPaths` to absolute paths under
 * `target.outputPath`, falling back to planned target files when no diff paths
 * were recorded.
 */
export function resolveIndexedTargetFiles(
  ctx: MigrationFlowContext,
  changedPaths: readonly string[] | undefined,
  fallbackTargetFiles: readonly string[] = [],
): string[] {
  const accepted = (changedPaths ?? [])
    .filter(relPath => relPath.length > 0)
    .map(relPath => resolve(ctx.config.target.outputPath, relPath));
  if (accepted.length > 0) {
    return [...new Set(accepted)];
  }
  return [...new Set(fallbackTargetFiles.filter(file => file.length > 0))];
}

/**
 * Return compilation unit IDs touched by `justCompletedTasks` for which every
 * task in `allTasks` belonging to that unit is now in `completedTaskIds`.
 */
export function findCompletedCompilationUnits(
  allTasks: readonly MigrationTask[],
  justCompletedTasks: readonly MigrationTask[],
  completedTaskIds: ReadonlySet<string>,
): string[] {
  const touchedUnits = new Set<string>();
  for (const task of justCompletedTasks) {
    if (task.compilationUnit) touchedUnits.add(task.compilationUnit);
  }
  if (touchedUnits.size === 0) return [];

  const unitTasks = new Map<string, MigrationTask[]>();
  for (const task of allTasks) {
    if (!task.compilationUnit || !touchedUnits.has(task.compilationUnit)) continue;
    const list = unitTasks.get(task.compilationUnit) ?? [];
    list.push(task);
    unitTasks.set(task.compilationUnit, list);
  }

  const completedUnits: string[] = [];
  for (const unit of touchedUnits) {
    const tasksInUnit = unitTasks.get(unit) ?? [];
    if (tasksInUnit.length > 0 && tasksInUnit.every(t => completedTaskIds.has(t.id))) {
      completedUnits.push(unit);
    }
  }
  return completedUnits.sort();
}

/** Incrementally re-index changed target files under the serialized git/DB limiter. */
export async function updateTargetIndex(
  ctx: MigrationFlowContext,
  files: string[],
  logContext: string,
): Promise<void> {
  if (!ctx.targetIndexer || files.length === 0) return;
  await ctx.gitLimiter(async () => {
    try {
      await ctx.targetIndexer!.updateForFiles(files);
    } catch (err) {
      ctx.logger.warn(
        `${logContext} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
}

/**
 * Trigger a non-fatal semantic SCIP rebuild of the target index under the
 * serialized git/DB limiter when subprocess execution is explicitly permitted.
 */
export async function rebuildTargetIndexWithScip(
  ctx: MigrationFlowContext,
  logContext: string,
): Promise<void> {
  if (!ctx.targetIndexer) return;
  if (ctx.config.kb.execution.allowSubprocessExecution !== true) return;
  await ctx.gitLimiter(async () => {
    try {
      await ctx.targetIndexer!.rebuildWithScip();
    } catch (err) {
      ctx.logger.warn(
        `${logContext} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });
}

/**
 * Execute a batch of agent invocations in parallel, updating peak concurrency.
 * Token usage for every completed invocation is recorded inside {@link launchAgentWithEvents}.
 */
export async function runParallelInvocations(
  ctx: MigrationFlowContext,
  _phase: PhaseId,
  invocations: AgentInvocation[],
  options: {
    signal: AbortSignal;
    concurrency?: number;
    launcher?: (invocation: AgentInvocation) => Promise<AgentResult>;
  },
): Promise<AgentResult[]> {
  const concurrency = options.concurrency ?? ctx.config.execution.maxParallelAgents ?? 3;
  const launcher = options.launcher ?? (inv => launchAgentWithEvents(ctx, inv, options.signal));
  const executor = new ParallelExecutor(concurrency, launcher, ctx.logger);
  const results = await executor.executeAll(invocations);
  ctx.peakConcurrency = Math.max(ctx.peakConcurrency, executor.peakConcurrency);
  return results;
}

// ─── Quality Gate & Budget Helpers ─────────────────────────────────────

export function getQualityGateMode(ctx: MigrationFlowContext): QualityGateMode {
  return ctx.config.pipeline.migration.qualityPolicy === 'advisory' ? 'advisory' : 'enforce';
}

/** Returns true if budget is OK, false if exceeded. */
export function checkBudget(ctx: MigrationFlowContext): boolean {
  if (!ctx.config.execution.tokenBudget) return true;
  const threshold = ctx.tokenTracker.checkThreshold(ctx.config.execution.tokenBudget);
  if (threshold === 'exceeded') {
    ctx.logger.event({
      type: 'budget-exceeded',
      usage: ctx.tokenTracker.getTotal(),
      budget: ctx.config.execution.tokenBudget,
    });
    return false;
  }
  if (threshold === 'warning') {
    const pct = Math.round(
      (ctx.tokenTracker.getTotal() / ctx.config.execution.tokenBudget) * 100,
    );
    ctx.logger.event({
      type: 'budget-warning',
      usage: ctx.tokenTracker.getTotal(),
      budget: ctx.config.execution.tokenBudget,
      percentage: pct,
    });
  }
  return true;
}

/**
 * Enforce the configured token budget immediately, failing the phase with a
 * {@link MigrationError} if usage already exceeds `execution.tokenBudget`.
 */
export function assertBudgetAvailable(
  ctx: MigrationFlowContext,
  phase: PhaseId,
  phaseName: string,
  scopeLabel: string,
): void {
  if (!checkBudget(ctx)) {
    const usage = ctx.tokenTracker.getTotal();
    const budget = ctx.config.execution.tokenBudget ?? 0;
    throw new BudgetExceededError(phase, phaseName, {
      phase,
      name: phaseName,
      success: false,
      duration: 0,
      error: `Token budget exceeded before ${scopeLabel} (${usage.toLocaleString()} / ${budget.toLocaleString()} tokens)`,
    });
  }
}

// ─── Transient In-Memory Phase 4 Task Timing ───────────────────────────

export function recordPhase4TaskStart(ctx: MigrationFlowContext, taskId: string): void {
  ctx.taskStartedAtMs ??= new Map();
  ctx.taskStartedAtMs.set(taskId, Date.now());
}

export function getPhase4TaskDuration(ctx: MigrationFlowContext, taskId: string): number | undefined {
  const startedAtMs = ctx.taskStartedAtMs?.get(taskId);
  return startedAtMs === undefined ? undefined : Math.max(0, Date.now() - startedAtMs);
}
