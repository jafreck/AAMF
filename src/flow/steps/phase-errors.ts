/**
 * Shared phase failure assertions and token-budget guards.
 *
 * Kept in a leaf module with no dependency on `command-runner.ts` so both
 * `command-runner.ts` and `shared.ts` can enforce budget limits without
 * circular imports.
 */

import type { PhaseResult } from '../../agents/types.js';
import type { MigrationFlowContext } from '../context.js';
import type { PhaseId } from '../phases.js';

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
 * if it is not. Every phase is critical — a failure halts the flow.
 */
export function assertPhaseSuccess(result: PhaseResult): void {
  if (!result.success) {
    throw new MigrationError(result.phase, result.name, result);
  }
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
 * {@link BudgetExceededError} if usage already exceeds `execution.tokenBudget`.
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
