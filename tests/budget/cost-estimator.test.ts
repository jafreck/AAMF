import { describe, it, expect } from 'vitest';
import { CostEstimator, createCostEstimatorFromSpec } from '../../src/budget/cost-estimator.js';
import { DEFAULT_MODEL_TIERS, MigrationSpecSchema } from '../../src/spec/schema.js';

describe('CostEstimator', () => {
  const estimator = new CostEstimator();

  it.each([
    ['fast', 1, 5],
    ['balanced', 3, 15],
    ['frontier', 5, 25],
  ] as const)('prices the shipped %s tier by name, including both cache buckets', (tier, input, output) => {
    const model = DEFAULT_MODEL_TIERS[tier].model;
    expect(estimator.getSupportedModels()).toContain(model);
    const estimate = estimator.estimate(model, 3_000_000, 1_000_000, 1_000_000, 1_000_000);
    expect(estimate.input).toBe(input + 1.25 * input);
    expect(estimate.cached).toBeCloseTo(0.1 * input);
    expect(estimate.output).toBe(output);
  });

  it('uses independent absolute cache prices from the spec when fresh input is free', () => {
    const spec = MigrationSpecSchema.parse({
      projectName: 'codec',
      source: { path: 'src', language: 'c' },
      target: { outputPath: 'out', language: 'rust' },
      agents: { costOverrides: {
        'custom-model': {
          inputPerMillionUsd: 0,
          outputPerMillionUsd: 5,
          cachedInputPerMillionUsd: 2,
          cacheWritePerMillionUsd: 3,
        },
      } },
    });
    const estimate = createCostEstimatorFromSpec(spec).estimate('custom-model', 4_000_000, 1_000_000, 2_000_000, 1_000_000);
    expect(estimate).toEqual({ input: 3, cached: 4, output: 5, total: 12 });
  });

  it('should calculate correct pricing for claude-opus-5.5 (1M tokens each)', () => {
    const result = estimator.estimate('claude-opus-5.5', 1_000_000, 1_000_000);
    expect(result.input).toBe(5.00);
    expect(result.output).toBe(25.00);
    expect(result.total).toBe(30.00);
  });

  it('should calculate correct pricing for gpt-6.2-sol (1M tokens each)', () => {
    const result = estimator.estimate('gpt-6.2-sol', 1_000_000, 1_000_000);
    expect(result.input).toBe(2.00);
    expect(result.output).toBe(16.00);
    expect(result.total).toBe(18.00);
  });

  it('should calculate correct pricing for claude-sonnet-5.5 (1M tokens each)', () => {
    const result = estimator.estimate('claude-sonnet-5.5', 1_000_000, 1_000_000);
    expect(result.input).toBe(3.00);
    expect(result.output).toBe(15.00);
    expect(result.total).toBe(18.00);
  });

  it('should fall back to default pricing ($5/$15) for unknown model', () => {
    const est = new CostEstimator();
    const result = est.estimate('unknown-model-xyz', 1_000_000, 1_000_000);
    expect(result.input).toBe(5.00);
    expect(result.output).toBe(15.00);
    expect(result.total).toBe(20.00);
  });

  it('should use the same default pricing for repeated unknown models', () => {
    const est = new CostEstimator();
    const r1 = est.estimate('new-unknown', 1_000_000, 1_000_000);
    const r2 = est.estimate('new-unknown', 1_000_000, 1_000_000);
    expect(r1.total).toBe(r2.total);
  });

  it('should use costOverrides when provided', () => {
    const est = new CostEstimator({
      'my-custom-model': { input: 1.00, output: 2.00 },
    });
    const result = est.estimate('my-custom-model', 1_000_000, 1_000_000);
    expect(result.input).toBe(1.00);
    expect(result.output).toBe(2.00);
    expect(result.total).toBe(3.00);
    expect(est.getSupportedModels()).toContain('my-custom-model');
  });

  it('should prefer costOverrides over built-in pricing', () => {
    const est = new CostEstimator({
      'claude-opus-5.5': { input: 99.00, output: 99.00 },
    });
    const result = est.estimate('claude-opus-5.5', 1_000_000, 1_000_000);
    expect(result.input).toBe(99.00);
    expect(result.output).toBe(99.00);
  });

  it('should split 80/20 with estimateFromTotal', () => {
    const result = estimator.estimateFromTotal('gpt-6.2-sol', 1000);
    // 800 prompt, 200 completion
    const promptTokens = Math.round(1000 * 0.8);
    const completionTokens = 1000 - promptTokens;
    const expected = estimator.estimate('gpt-6.2-sol', promptTokens, completionTokens);
    expect(result.input).toBeCloseTo(expected.input, 10);
    expect(result.output).toBeCloseTo(expected.output, 10);
    expect(result.total).toBeCloseTo(expected.total, 10);
  });

  it('should format cost correctly', () => {
    expect(CostEstimator.formatCost(1.5)).toBe('$1.5000');
    expect(CostEstimator.formatCost(0)).toBe('$0.0000');
  });

  it('should list known models including current Copilot CLI model names', () => {
    const models = estimator.getSupportedModels();
    expect(models).toContain('claude-sonnet-5.5');
    expect(models).toContain('claude-opus-5.5');
    expect(models).toContain('claude-haiku-5.5');
    expect(models).toContain('gpt-6.2-sol');
    expect(models).toContain('gpt-6.2-astra');
    expect(models).toContain('gpt-6.1-sol');
    expect(models).toContain('gpt-5.6-sol');
    expect(models).toContain('gemini-4-neon');
    expect(models).toContain('gemini-4-hydrogen');
    expect(models).toContain('gemini-3.8-flash');
    expect(models).toContain('grok-4.7');
    expect(models).toContain('mai-code-2');
  });

  it('should list Claude Code CLI model identifiers (dash notation)', () => {
    const models = estimator.getSupportedModels();
    expect(models).toContain('claude-sonnet-5-5');
    expect(models).toContain('claude-haiku-5-5');
    expect(models).toContain('claude-opus-5-5');
    expect(models).toContain('claude-sonnet-5');
  });

  it('should calculate cached token cost at 10% of input price for claude-sonnet-5-5', () => {
    const result = estimator.estimate('claude-sonnet-5-5', 0, 0, 1_000_000);
    // input price = $3/M, cached read = 10% = $0.30/M for 1M tokens
    expect(result.cached).toBeCloseTo(0.30, 10);
    expect(result.total).toBeCloseTo(0.30, 10);
  });

  it('should include cached cost in total', () => {
    const result = estimator.estimate('claude-sonnet-5-5', 1_000_000, 1_000_000, 1_000_000);
    // All 1M prompt tokens are cached → input (non-cached) = 0, cached = 0.30, output = 15.00
    expect(result.input).toBe(0);
    expect(result.output).toBe(15.00);
    expect(result.cached).toBeCloseTo(0.30, 10);
    expect(result.total).toBeCloseTo(15.30, 10);
  });

  it('should correctly split cost between cached and non-cached input tokens', () => {
    // 2M prompt tokens total, 1M of which are cached
    const result = estimator.estimate('claude-sonnet-5-5', 2_000_000, 500_000, 1_000_000);
    // non-cached input: 1M * $3/M = $3.00
    // cached input: 1M * $3/M * 0.1 = $0.30
    // output: 500K * $15/M = $7.50
    expect(result.input).toBeCloseTo(3.00, 10);
    expect(result.cached).toBeCloseTo(0.30, 10);
    expect(result.output).toBeCloseTo(7.50, 10);
    expect(result.total).toBeCloseTo(10.80, 10);
  });

  it('should apply per-model cache-write multipliers (1.25x for Claude, 1.0x for GPT/Gemini)', () => {
    // Claude: 1M cache-write tokens at $3/M * 1.25 = $3.75
    const claude = estimator.estimate('claude-sonnet-5.5', 1_000_000, 0, 0, 1_000_000);
    expect(claude.input).toBeCloseTo(3.75, 10);
    expect(claude.cached).toBe(0);
    expect(claude.total).toBeCloseTo(3.75, 10);

    // GPT: 1M cache-write tokens at $2/M * 1.0 = $2.00
    const gpt = estimator.estimate('gpt-6.2-sol', 1_000_000, 0, 0, 1_000_000);
    expect(gpt.input).toBeCloseTo(2.00, 10);
    expect(gpt.total).toBeCloseTo(2.00, 10);
  });

  it('should respect custom cacheReadMultiplier and cacheWriteMultiplier in costOverrides', () => {
    const custom = new CostEstimator({
      'custom-cached': { input: 10.0, output: 20.0, cacheReadMultiplier: 0.25, cacheWriteMultiplier: 1.5 },
    });
    // 3M prompt = 1M fresh ($10) + 1M cache-write ($15) + 1M cache-read ($2.50), 0 output
    const result = custom.estimate('custom-cached', 3_000_000, 0, 1_000_000, 1_000_000);
    expect(result.input).toBeCloseTo(25.00, 10);
    expect(result.cached).toBeCloseTo(2.50, 10);
    expect(result.total).toBeCloseTo(27.50, 10);
  });

  it('should calculate correct pricing for claude-haiku-5.5', () => {
    const result = estimator.estimate('claude-haiku-5.5', 1_000_000, 1_000_000);
    expect(result.input).toBe(1.00);
    expect(result.output).toBe(5.00);
    expect(result.total).toBe(6.00);
  });

  it('should calculate correct pricing for gpt-5.6-sol-fast', () => {
    const result = estimator.estimate('gpt-5.6-sol-fast', 1_000_000, 1_000_000);
    expect(result.input).toBe(3.50);
    expect(result.output).toBe(28.00);
    expect(result.total).toBe(31.50);
  });

  it('should calculate correct pricing for gemini-4-neon', () => {
    const result = estimator.estimate('gemini-4-neon', 1_000_000, 1_000_000);
    expect(result.input).toBe(2.00);
    expect(result.output).toBe(12.00);
    expect(result.total).toBe(14.00);
  });

  it('should calculate correct pricing for grok-4.7', () => {
    const result = estimator.estimate('grok-4.7', 1_000_000, 1_000_000);
    expect(result.input).toBe(3.00);
    expect(result.output).toBe(15.00);
    expect(result.total).toBe(18.00);
  });

  it('should return zero cached cost when cachedInputTokens is omitted', () => {
    const result = estimator.estimate('claude-sonnet-5-5', 1_000_000, 0);
    expect(result.cached).toBe(0);
    expect(result.total).toBe(result.input + result.output);
  });

  it('should handle zero tokens without error', () => {
    const result = estimator.estimate('gpt-6.2-sol', 0, 0);
    expect(result.input).toBe(0);
    expect(result.output).toBe(0);
    expect(result.total).toBe(0);
  });

  it('should project cost for a model and average token count', () => {
    const result = estimator.projectCost('claude-sonnet-5.5', 5000);
    expect(result.total).toBeGreaterThan(0);
    // Cross-check: projectCost should match estimateFromTotal
    const expected = estimator.estimateFromTotal('claude-sonnet-5.5', 5000);
    expect(result.total).toBeCloseTo(expected.total, 10);
  });

  it('should project cost of zero for zero tokens', () => {
    const result = estimator.projectCost('gpt-6.2-sol', 0);
    expect(result.total).toBe(0);
  });

  it('should not leak legacy framework default models (e.g. gpt-4o-mini) when using AAMF pricing table', () => {
    // Framework default gpt-4o-mini is $0.15/$0.60 per 1M; AAMF default fallback is $5/$15 per 1M
    const result = estimator.estimate('gpt-4o-mini', 1_000_000, 1_000_000);
    expect(result.input).toBeCloseTo(5.00, 10);
    expect(result.output).toBeCloseTo(15.00, 10);
    expect(result.total).toBeCloseTo(20.00, 10);
  });
});
