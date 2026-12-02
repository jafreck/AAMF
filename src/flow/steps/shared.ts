/**
 * Shared helpers for runtime-owned migration flow steps.
 *
 * Re-exports domain-specific helpers from model-routing, git-automation,
 * command-runner, and parity-helpers alongside shared phase assertions,
 * budget gating, quality-gate policy, and checkpoint cursor helpers.
 */

import { join } from 'node:path';
import type { AgentInvocation, AgentResult, CompilationUnit, PhaseResult } from '../../agents/types.js';
import type { MigrationFlowContext, QualityGateMode } from '../context.js';
import type { Phase4TaskSubstepState, Phase5Cursor, Phase7Cursor } from '../../core/checkpoint.js';
import type { Phase4TaskSubstep } from '../phase4-substeps.js';
import type { PhaseId } from '../phases.js';
import { nodeIdToPhase } from '../phase-registry.js';
import { ParallelExecutor } from '../../execution/parallel-executor.js';
import { fileExists, readJson } from '../../util/fs.js';
import { runCommand } from './command-runner.js';
import { launchAgentWithEvents, recordTokens } from './model-routing.js';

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
  applyRoutingCaps,
  buildInvocation,
  launchAgentWithEvents,
  launchAgentWithInfraRetry,
  recordTokens,
} from './model-routing.js';

export {
  GitPublicationError,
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
        error: `Phase ${phase} ${check.label} gate failed: ${result.error ?? 'unknown'}`,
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
  options?: { onlyIfPending?: boolean; stopTargetKbServer?: boolean },
): Promise<void> {
  const entry = await ctx.targetChanges.getJournalEntry(scopeId);
  if (!entry || entry.status !== 'active') return;
  if (options?.stopTargetKbServer !== false && ctx.targetKbServer) {
    await ctx.targetKbServer.stop();
    ctx.targetKbServer = undefined;
  }
  await ctx.targetChanges.rollback(scopeId);
  if (ctx.targetIndexer) await ctx.targetIndexer.invalidate();
  await ctx.checkpoint.invalidateExecutionFromPhase(phase, nodeIdToPhase);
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
 * Execute a batch of agent invocations in parallel, updating peak concurrency
 * and recording token usage for every completed invocation.
 */
export async function runParallelInvocations(
  ctx: MigrationFlowContext,
  phase: PhaseId,
  invocations: AgentInvocation[],
  options: {
    signal: AbortSignal;
    concurrency?: number;
    launcher?: (invocation: AgentInvocation) => Promise<AgentResult>;
  },
): Promise<AgentResult[]> {
  const concurrency = options.concurrency ?? ctx.config.options.maxParallelAgents ?? 3;
  const launcher = options.launcher ?? (inv => launchAgentWithEvents(ctx, inv, options.signal));
  const executor = new ParallelExecutor(concurrency, launcher, ctx.logger);
  const results = await executor.executeAll(invocations);
  ctx.peakConcurrency = Math.max(ctx.peakConcurrency, executor.peakConcurrency);
  for (const result of results) {
    recordTokens(ctx, result, phase);
  }
  return results;
}

// ─── Quality Gate & Budget Helpers ─────────────────────────────────────

export function getQualityGateMode(ctx: MigrationFlowContext): QualityGateMode {
  return ctx.config.options.qualityPolicy === 'advisory' ? 'advisory' : 'enforce';
}

/** Returns true if budget is OK, false if exceeded. */
export function checkBudget(ctx: MigrationFlowContext): boolean {
  if (!ctx.config.options.tokenBudget) return true;
  const threshold = ctx.tokenTracker.checkThreshold(ctx.config.options.tokenBudget);
  if (threshold === 'exceeded') {
    ctx.logger.event({
      type: 'budget-exceeded',
      usage: ctx.tokenTracker.getTotal(),
      budget: ctx.config.options.tokenBudget,
    });
    return false;
  }
  if (threshold === 'warning') {
    const pct = Math.round(
      (ctx.tokenTracker.getTotal() / ctx.config.options.tokenBudget) * 100,
    );
    ctx.logger.event({
      type: 'budget-warning',
      usage: ctx.tokenTracker.getTotal(),
      budget: ctx.config.options.tokenBudget,
      percentage: pct,
    });
  }
  return true;
}

// ─── Phase 4/5/6/7 Checkpoint Cursor Helpers ───────────────────────────

export function getPhase4TaskState(ctx: MigrationFlowContext, taskId: string): Phase4TaskSubstepState {
  return ctx.checkpoint.getPhase4TaskState(taskId);
}

export function hasPhase4Substep(ctx: MigrationFlowContext, taskId: string, substep: Phase4TaskSubstep): boolean {
  return ctx.checkpoint.getPhase4TaskState(taskId).completedSubsteps.includes(substep);
}

export function registerPhase4TaskScope(
  ctx: MigrationFlowContext,
  taskId: string,
  scopeExecutionPrefix: string,
): void {
  ctx.checkpoint.registerPhase4TaskScope(taskId, scopeExecutionPrefix);
}

export async function markPhase4TaskStarted(ctx: MigrationFlowContext, taskId: string): Promise<void> {
  await ctx.checkpoint.markPhase4TaskStarted(taskId);
}

export function getPhase4TaskDuration(ctx: MigrationFlowContext, taskId: string): number | undefined {
  const startedAtMs = ctx.checkpoint.getPhase4TaskState(taskId).startedAtMs;
  return startedAtMs === undefined ? undefined : Math.max(0, Date.now() - startedAtMs);
}

export async function markPhase4Substep(
  ctx: MigrationFlowContext,
  taskId: string,
  substep: Phase4TaskSubstep,
  executionId?: string,
): Promise<void> {
  await ctx.checkpoint.markPhase4Substep(taskId, substep, executionId);
}

export function getPhase5Cursor(ctx: MigrationFlowContext): Phase5Cursor {
  return ctx.checkpoint.getPhaseCursor('5');
}

export async function savePhase5Cursor(ctx: MigrationFlowContext, cursor: Phase5Cursor): Promise<void> {
  await ctx.checkpoint.setPhaseCursor('5', cursor);
}

export function getPhase6Cursor(ctx: MigrationFlowContext): { completedAgents: string[]; completedSuites: string[]; lastSuccessfulStep?: string } {
  return ctx.checkpoint.getPhaseCursor('6');
}

export async function savePhase6Cursor(ctx: MigrationFlowContext, cursor: { completedAgents: string[]; completedSuites?: string[]; lastSuccessfulStep?: string }): Promise<void> {
  await ctx.checkpoint.setPhaseCursor('6', cursor);
}

export function getPhase7Cursor(ctx: MigrationFlowContext): Phase7Cursor {
  return ctx.checkpoint.getPhaseCursor('7');
}

export async function savePhase7Cursor(ctx: MigrationFlowContext, cursor: Phase7Cursor): Promise<void> {
  await ctx.checkpoint.setPhaseCursor('7', cursor);
}
