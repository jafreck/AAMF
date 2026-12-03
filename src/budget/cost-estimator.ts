/**
 * @module cost-estimator
 * Estimates monetary cost from token usage for current LLM model generations.
 *
 * Delegates to @cadre-dev/framework's CostEstimator, passing AAMF's
 * model pricing table via the `models` config. AAMF-specific
 * methods (projectCost, formatCost) wrap the framework's API.
 */
import { CostEstimator as FrameworkCostEstimator } from '@cadre-dev/framework/core';

/** Pricing per 1 M tokens (USD) for input and output, plus per-model cache multipliers. */
interface ModelPricingEntry {
  input: number;
  output: number;
  cacheReadMultiplier: number;
  cacheWriteMultiplier: number;
}

const DEFAULT_CACHE_READ_MULTIPLIER = 0.1;
const DEFAULT_CACHE_WRITE_MULTIPLIER = 1.0;

const MODEL_PRICING: Record<string, ModelPricingEntry> = {
  // ── Claude 5.x (dot notation — Copilot CLI) ───────────────────────
  'claude-opus-5.5':        { input:  5.00, output:  25.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 },
  'claude-sonnet-5.5':      { input:  3.00, output:  15.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 },
  'claude-sonnet-5':        { input:  3.00, output:  15.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 },
  'claude-haiku-5.5':       { input:  1.00, output:   5.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 },
  // ── Claude 5.x (dash notation — Claude Code CLI) ──────────────────
  'claude-opus-5-5':        { input:  5.00, output:  25.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 },
  'claude-sonnet-5-5':      { input:  3.00, output:  15.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 },
  'claude-haiku-5-5':       { input:  1.00, output:   5.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 },
  // ── GPT 6.x / 5.6 family ──────────────────────────────────────────
  'gpt-6.2-sol':            { input:  2.00, output:  16.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-6.2-astra':          { input:  2.00, output:  16.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-6.1-sol':            { input:  2.00, output:  16.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-6.1-terra':          { input:  2.00, output:  16.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-6-sol':              { input:  1.75, output:  14.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-6-astra':            { input:  1.75, output:  14.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-6-luna':             { input:  1.25, output:  10.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-5.6-sol':            { input:  1.75, output:  14.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-5.6-sol-fast':       { input:  3.50, output:  28.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gpt-5.6-luna':           { input:  1.25, output:  10.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  // ── Gemini 4.x / 3.8 family ───────────────────────────────────────
  'gemini-4-neon':          { input:  2.00, output:  12.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gemini-4-hydrogen':      { input:  2.00, output:  12.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gemini-4-carbon':        { input:  1.25, output:  10.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gemini-4-argon':         { input:  1.25, output:  10.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'gemini-3.8-flash':       { input:  0.50, output:   3.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  // ── Grok & MAI ────────────────────────────────────────────────────
  'grok-4.7':               { input:  3.00, output:  15.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'grok-4.6':               { input:  3.00, output:  15.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'mai-code-2':             { input:  1.50, output:   6.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  'mai-code-2-flash':       { input:  0.40, output:   1.60, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
  // ── Default fallback ──────────────────────────────────────────────
  'default':                { input:  5.00, output:  15.00, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.0 },
};

/** Per-model cost override from user configuration. */
export interface CostOverride {
  input: number;
  output: number;
  cacheReadMultiplier?: number;
  cacheWriteMultiplier?: number;
}

const AAMF_DEFAULT_INPUT_RATIO = 0.8;

/**
 * Estimates the monetary cost of LLM API calls based on token counts
 * and per-model pricing tables, including per-model cache read/write multipliers.
 *
 * Delegates base total/projection math to @cadre-dev/framework's CostEstimator
 * while computing exact per-model cache read/write pricing locally.
 * Prices remain in USD per million tokens throughout the adapter.
 */
export class CostEstimator {
  private readonly inner: FrameworkCostEstimator;
  private readonly pricingTable: Record<string, ModelPricingEntry>;

  constructor(costOverrides?: Record<string, CostOverride>) {
    const baseModels: Record<string, { input: number; output: number }> = {};
    this.pricingTable = {};
    for (const [model, entry] of Object.entries(MODEL_PRICING)) {
      this.pricingTable[model] = { ...entry };
      baseModels[model] = { input: entry.input, output: entry.output };
    }
    const frameworkOverrides: Record<string, { input: number; output: number }> | undefined = costOverrides
      ? {}
      : undefined;
    if (costOverrides && frameworkOverrides) {
      for (const [model, override] of Object.entries(costOverrides)) {
        const existing = this.pricingTable[model];
        this.pricingTable[model] = {
          input: override.input,
          output: override.output,
          cacheReadMultiplier: override.cacheReadMultiplier ?? existing?.cacheReadMultiplier ?? DEFAULT_CACHE_READ_MULTIPLIER,
          cacheWriteMultiplier: override.cacheWriteMultiplier ?? existing?.cacheWriteMultiplier ?? DEFAULT_CACHE_WRITE_MULTIPLIER,
        };
        frameworkOverrides[model] = { input: override.input, output: override.output };
      }
    }

    this.inner = new FrameworkCostEstimator({
      models: baseModels,
      costOverrides: frameworkOverrides,
      pricingUnit: 'per-1m',
      defaultInputRatio: AAMF_DEFAULT_INPUT_RATIO,
      cacheDiscount: 1 - DEFAULT_CACHE_READ_MULTIPLIER,
    });
  }

  private resolvePricing(model: string): ModelPricingEntry {
    return Object.hasOwn(this.pricingTable, model)
      ? this.pricingTable[model]!
      : this.pricingTable['default']!;
  }

  /**
   * Estimate cost given explicit prompt and completion token counts.
   *
   * Returns: input = cost of fresh prompt tokens + cache-write tokens,
   * cached = cost of cached-read tokens at the model's cacheReadMultiplier,
   * output = completion cost, total = sum.
   */
  estimate(
    model: string,
    promptTokens: number,
    completionTokens: number,
    cachedInputTokens?: number,
    cacheWriteTokens?: number,
  ): { input: number; output: number; cached: number; total: number } {
    const pricing = this.resolvePricing(model);
    const safePrompt = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0;
    const safeCompletion = Number.isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0;
    const cacheRead = cachedInputTokens !== undefined && Number.isFinite(cachedInputTokens) && cachedInputTokens > 0
      ? cachedInputTokens
      : 0;
    const cacheWrite = cacheWriteTokens !== undefined && Number.isFinite(cacheWriteTokens) && cacheWriteTokens > 0
      ? cacheWriteTokens
      : 0;
    // Ensure effectivePrompt >= cacheRead + cacheWrite so fresh input never goes negative
    const effectivePrompt = Math.max(safePrompt, cacheRead + cacheWrite);
    const freshInput = effectivePrompt - cacheRead - cacheWrite;

    const freshInputCost = (freshInput / 1_000_000) * pricing.input;
    const cacheWriteCost = (cacheWrite / 1_000_000) * pricing.input * pricing.cacheWriteMultiplier;
    const cachedCost = (cacheRead / 1_000_000) * pricing.input * pricing.cacheReadMultiplier;
    const outputCost = (safeCompletion / 1_000_000) * pricing.output;
    const inputCost = freshInputCost + cacheWriteCost;
    return {
      input: inputCost,
      output: outputCost,
      cached: cachedCost,
      total: inputCost + cachedCost + outputCost,
    };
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
