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

/**
 * Estimates the monetary cost of LLM API calls based on token counts
 * and per-model pricing tables.
 *
 * Delegates to @cadre-dev/framework's CostEstimator for the core math,
 * supplying AAMF's pricing table as the `models` config. The framework
 * uses per-1K pricing; AAMF's table is per-1M — converted on construction.
 */
export class CostEstimator {
  private readonly inner: FrameworkCostEstimator;

  constructor(costOverrides?: Record<string, CostOverride>) {
    // Merge AAMF's built-in pricing with user overrides, converting per-1M to per-1K
    const merged: Record<string, { input: number; output: number }> = {};
    for (const [model, pricing] of Object.entries(MODEL_PRICING)) {
      merged[model] = { input: pricing.input / 1000, output: pricing.output / 1000 };
    }
    if (costOverrides) {
      for (const [model, pricing] of Object.entries(costOverrides)) {
        merged[model] = { input: pricing.input / 1000, output: pricing.output / 1000 };
      }
    }
    this.inner = new FrameworkCostEstimator({
      costOverrides: merged,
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
  ): { input: number; output: number; cached: number; total: number } {
    const outputEst = this.inner.estimateDetailed(0, completionTokens, model);
    const output = outputEst.outputCost;

    if (cachedInputTokens !== undefined && cachedInputTokens > 0) {
      const nonCachedPrompt = Math.max(0, promptTokens - cachedInputTokens);
      const nonCachedEst = this.inner.estimateDetailed(nonCachedPrompt, 0, model);
      // Cached tokens billed at 50% of input price
      const cachedEst = this.inner.estimateDetailed(cachedInputTokens, 0, model);
      const cached = cachedEst.inputCost * 0.5;
      const input = nonCachedEst.inputCost;
      return { input, output, cached, total: input + output + cached };
    }

    const inputEst = this.inner.estimateDetailed(promptTokens, 0, model);
    return { input: inputEst.inputCost, output, cached: 0, total: inputEst.inputCost + output };
  }

  /**
   * Estimate cost from a single total-token count.
   * Uses AAMF's 80/20 prompt/completion split.
   */
  estimateFromTotal(
    model: string,
    totalTokens: number,
  ): { input: number; output: number; total: number } {
    const promptTokens = Math.round(totalTokens * 0.8);
    const completionTokens = totalTokens - promptTokens;
    const est = this.estimate(model, promptTokens, completionTokens);
    return { input: est.input, output: est.output, total: est.total };
  }

  /**
   * Project the cost of a single invocation given a model and average token count.
   */
  projectCost(model: string, avgTokensPerTask: number): { total: number } {
    return { total: this.estimateFromTotal(model, avgTokensPerTask).total };
  }

  /** Return the list of model identifiers with known pricing. */
  getSupportedModels(): string[] {
    return Object.keys(MODEL_PRICING).filter(k => k !== 'default');
  }

  /**
   * Format a numeric cost value as a USD string (four decimal places).
   */
  static formatCost(cost: number): string {
    return `$${cost.toFixed(4)}`;
  }
}
