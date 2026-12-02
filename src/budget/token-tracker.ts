/**
 * @module token-tracker
 * Thin AAMF adapter over `@cadre-dev/framework/runtime`'s `TokenTracker`.
 */

import { TokenTracker as FrameworkTokenTracker } from '@cadre-dev/framework/runtime';

/** Serialized token usage checkpoint snapshot. */
export interface TokenCheckpointData {
  total: number;
  byPhase: Record<number, number>;
  byAgent: Record<string, number>;
  byTask?: Record<string, number>;
  cachedInput?: number;
}

/**
 * Tracks cumulative token usage broken down by agent, phase, and task,
 * delegating all accounting, threshold checks, and aggregate restoration
 * to `@cadre-dev/framework/runtime`'s `TokenTracker`.
 */
export class TokenTracker {
  private inner = new FrameworkTokenTracker();

  /** Record token usage for a given agent and phase. */
  record(agent: string, phase: number, tokens: number, cachedInput?: number, taskId?: string): void {
    this.inner.record(taskId, agent, phase, tokens, undefined, undefined, cachedInput, taskId);
  }

  /** Return the total number of cached input tokens accumulated. */
  getCachedInput(): number {
    return this.inner.getCachedInput();
  }

  /** Return the total number of tokens consumed. */
  getTotal(): number {
    return this.inner.getTotal();
  }

  /** Return token usage keyed by agent name. */
  getByAgent(): Record<string, number> {
    return this.inner.getByAgent();
  }

  /** Return token usage keyed by phase number. */
  getByPhase(): Record<number, number> {
    return this.inner.getByPhase();
  }

  /** Return token usage keyed by task ID. */
  getByTask(): Record<string, number> {
    return this.inner.getByTask();
  }

  /** Check whether total usage is within the given budget (non-positive budget disables enforcement). */
  isWithinBudget(budget: number): boolean {
    if (!Number.isFinite(budget) || budget <= 0) return true;
    return this.inner.isWithinBudget(budget);
  }

  /**
   * Check budget threshold status.
   *
   * @returns `'ok'` when budget is unset/non-positive or usage is below 80 %, `'warning'` between 80–100 %, `'exceeded'` above 100 %.
   */
  checkThreshold(budget: number): 'ok' | 'warning' | 'exceeded' {
    if (!Number.isFinite(budget) || budget <= 0) return 'ok';
    return this.inner.checkThreshold(budget);
  }

  /**
   * Estimate the number of tokens in a text string (rough heuristic: 1 token ≈ 4 chars).
   */
  static estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }

  /** Restore tracker state from checkpoint data. */
  loadFromCheckpoint(data: TokenCheckpointData): void {
    this.inner = new FrameworkTokenTracker();
    this.inner.loadFromAggregates({
      total: data.total,
      byPhase: data.byPhase,
      byAgent: data.byAgent,
      byTask: data.byTask,
      byWorkItem: data.byTask,
      cachedInput: data.cachedInput,
    });
  }

  /** Export current state for checkpoint serialization. */
  toCheckpointData(): TokenCheckpointData {
    const snap = this.inner.toCheckpointData();
    return {
      total: snap.total,
      byPhase: snap.byPhase ?? {},
      byAgent: snap.byAgent ?? {},
      ...(snap.byTask && Object.keys(snap.byTask).length > 0 ? { byTask: snap.byTask } : {}),
      ...(snap.cachedInput && snap.cachedInput > 0 ? { cachedInput: snap.cachedInput } : {}),
    };
  }
}
