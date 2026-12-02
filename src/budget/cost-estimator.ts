/**
 * @module cost-estimator
 * Estimates monetary cost from token usage for current LLM model generations.
 *
 * Delegates to @cadre-dev/framework's CostEstimator, passing AAMF's
 * model pricing table via the `models` config. AAMF-specific
 * methods (projectCost, formatCost) wrap the framework's API.
 */
import { CostEstimator as FrameworkCostEstimator } from '@cadre-dev/framework/core';

/** Pricing per 1 M tokens (USD) for input and output. */
const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  // ── Claude 5.x (dot notation — Copilot CLI) ───────────────────────
  'claude-opus-5.5':        { input:  5.00, output:  25.00 },
  'claude-sonnet-5.5':      { input:  3.00, output:  15.00 },
  'claude-sonnet-5':        { input:  3.00, output:  15.00 },
  'claude-haiku-5.5':       { input:  1.00, output:   5.00 },
  // ── Claude 5.x (dash notation — Claude Code CLI) ──────────────────
  'claude-opus-5-5':        { input:  5.00, output:  25.00 },
  'claude-sonnet-5-5':      { input:  3.00, output:  15.00 },
  'claude-haiku-5-5':       { input:  1.00, output:   5.00 },
  // ── GPT 6.x / 5.6 family ──────────────────────────────────────────
  'gpt-6.2-sol':            { input:  2.00, output:  16.00 },
  'gpt-6.2-astra':          { input:  2.00, output:  16.00 },
  'gpt-6.1-sol':            { input:  2.00, output:  16.00 },
  'gpt-6.1-terra':          { input:  2.00, output:  16.00 },
  'gpt-6-sol':              { input:  1.75, output:  14.00 },
  'gpt-6-astra':            { input:  1.75, output:  14.00 },
  'gpt-6-luna':             { input:  1.25, output:  10.00 },
  'gpt-5.6-sol':            { input:  1.75, output:  14.00 },
  'gpt-5.6-sol-fast':       { input:  3.50, output:  28.00 },
  'gpt-5.6-luna':           { input:  1.25, output:  10.00 },
  // ── Gemini 4.x / 3.8 family ───────────────────────────────────────
  'gemini-4-neon':          { input:  2.00, output:  12.00 },
  'gemini-4-hydrogen':      { input:  2.00, output:  12.00 },
  'gemini-4-carbon':        { input:  1.25, output:  10.00 },
  'gemini-4-argon':         { input:  1.25, output:  10.00 },
  'gemini-3.8-flash':       { input:  0.50, output:   3.00 },
  // ── Grok & MAI ────────────────────────────────────────────────────
  'grok-4.7':               { input:  3.00, output:  15.00 },
  'grok-4.6':               { input:  3.00, output:  15.00 },
  'mai-code-2':             { input:  1.50, output:   6.00 },
  'mai-code-2-flash':       { input:  0.40, output:   1.60 },
  // ── Default fallback ──────────────────────────────────────────────
  'default':                { input:  5.00, output:  15.00 },
};

/** Per-model cost override from user configuration. */
export interface CostOverride {
  input: number;
  output: number;
}

/** AAMF bills cached input tokens at 50% of the standard input rate (50% discount). */
const AAMF_CACHE_DISCOUNT = 0.5;
const AAMF_DEFAULT_INPUT_RATIO = 0.8;

/**
 * Estimates the monetary cost of LLM API calls based on token counts
 * and per-model pricing tables.
 *
 * Delegates to @cadre-dev/framework's CostEstimator for the core math,
 * supplying AAMF's pricing table via `models` (replacing framework defaults)
 * along with AAMF's 80/20 input ratio and 50% cache discount.
 * Prices remain in USD per million tokens throughout the adapter.
 */
export class CostEstimator {
  private readonly inner: FrameworkCostEstimator;

  constructor(costOverrides?: Record<string, CostOverride>) {
    this.inner = new FrameworkCostEstimator({
      models: MODEL_PRICING,
      costOverrides,
      pricingUnit: 'per-1m',
      defaultInputRatio: AAMF_DEFAULT_INPUT_RATIO,
      cacheDiscount: AAMF_CACHE_DISCOUNT,
    });
  }

  /**
   * Estimate cost given explicit prompt and completion token counts.
   *
   * Returns: input = cost of non-cached prompt tokens, cached = cost of
   * cached tokens at 50% rate, output = completion cost, total = sum.
   */
  estimate(
    model: string,
    promptTokens: number,
    completionTokens: number,
    cachedInputTokens?: number,
    cacheWriteTokens?: number,
  ): { input: number; output: number; cached: number; total: number } {
    const hasCacheRead = cachedInputTokens !== undefined && cachedInputTokens > 0;
    const hasCacheWrite = cacheWriteTokens !== undefined && cacheWriteTokens > 0;
    if (hasCacheRead || hasCacheWrite) {
      const cacheRead = hasCacheRead ? cachedInputTokens : 0;
      const cacheWrite = hasCacheWrite ? cacheWriteTokens : 0;
      // Ensure effectivePrompt >= cacheRead + cacheWrite so fresh input never goes negative
      const effectivePrompt = Math.max(promptTokens, cacheRead + cacheWrite);
      const est = this.inner.estimateWithCache(effectivePrompt, completionTokens, cacheRead, model, cacheWrite);
      if (est.freshInputCost === undefined || est.cachedInputCost === undefined) {
        throw new Error('Cadre CostEstimator did not return the required cached-input cost breakdown');
      }
      return {
        input: est.freshInputCost + (est.cacheWriteCost ?? 0),
        output: est.outputCost,
        cached: est.cachedInputCost,
        total: est.totalCost,
      };
    }

    const est = this.inner.estimateDetailed(promptTokens, completionTokens, model);
    return { input: est.inputCost, output: est.outputCost, cached: 0, total: est.totalCost };
  }

  /**
   * Estimate cost from a single total-token count.
   * Uses AAMF's 80/20 prompt/completion split via the framework CostEstimator.
   */
  estimateFromTotal(
    model: string,
    totalTokens: number,
  ): { input: number; output: number; total: number } {
    const est = this.inner.estimate(totalTokens, model);
    return { input: est.inputCost, output: est.outputCost, total: est.totalCost };
  }

  /**
   * Project the cost of a single invocation given a model and average token count.
   */
  projectCost(model: string, avgTokensPerTask: number): { total: number } {
    return { total: this.inner.projectCost(avgTokensPerTask, model).totalCost };
  }

  /** Return the list of model identifiers with known pricing. */
  getSupportedModels(): string[] {
    return this.inner.getSupportedModels();
  }

  /**
   * Format a numeric cost value as a USD string (four decimal places).
   */
  static formatCost(cost: number): string {
    return FrameworkCostEstimator.formatCost(cost);
  }
}
