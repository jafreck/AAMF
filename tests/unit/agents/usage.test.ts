import type { AgentResult, TokenUsageDetail } from '@cadre-dev/framework/runtime';
import { expect, it } from 'vitest';
import { measured } from '../../../src/agents/usage.ts';

function response(tokenUsage: AgentResult['tokenUsage'], overrides: Partial<AgentResult> = {}): AgentResult {
  return { agent: 'agent', success: true, exitCode: 0, timedOut: false, duration: 12, stdout: '', stderr: '',
    outputPath: '', outputExists: false, tokenUsage, ...overrides };
}

function usage(status: TokenUsageDetail['status'] = 'complete'): TokenUsageDetail {
  return { model: 'mixed', status, input: 13, output: 5, cachedInput: 3, cacheWriteInput: 2,
    byModel: { first: { input: 7, output: 2, cachedInput: 3 }, second: { input: 4, output: 2, cacheWriteInput: 2 },
      unknown: { input: 2, output: 1 } } };
}

it('preserves model-keyed counters without turning multiple names into a singular observed model', () => {
  const receipt = measured(response(usage(), { providerCostUsd: 0.2 }), undefined);
  expect(receipt).toEqual({ durationMs: 12, queueMs: 0, coverage: 'complete', input: 13, output: 5, cacheRead: 3,
    cacheWrite: 2, cost: 0.2, costSource: 'provider', byModel: {
      first: { input: 7, output: 2, cacheRead: 3 }, second: { input: 4, output: 2, cacheWrite: 2 },
      unknown: { input: 2, output: 1 },
    } });
  expect(measured(response({ ...usage(), byModel: { first: { input: 7, output: 2 } } }), undefined).observedModel).toBe('first');
  expect(measured(response({ ...usage(), byModel: { first: { input: 7, output: 2 }, unknown: { input: 2, output: 1 } } }),
    undefined).observedModel).toBe('first');
  expect(measured(response(usage(), { observedModel: 'explicit' }), undefined)).toMatchObject({
    observedModel: 'explicit', byModel: { first: { input: 7 }, second: { input: 4 } },
  });
});

it('keeps partial and estimated usage distinct while retaining model counters and pricing', () => {
  const partial = measured(response({ ...usage('partial'), input: 0, output: 3, cachedInput: 0,
    byModel: { first: { input: 0, output: 3, cachedInput: 0 } } }), undefined);
  expect(partial).toMatchObject({ coverage: 'partial', output: 3, cacheRead: 0,
    byModel: { first: { input: 0, output: 3, cacheRead: 0 } } });
  expect(partial.input).toBeUndefined();
  const estimated = measured(response(usage('estimated'), { providerCostUsd: 0.1 }), undefined);
  expect(estimated).toMatchObject({ coverage: 'estimated', cost: 0.1, costSource: 'provider',
    byModel: { first: { input: 7, output: 2 }, second: { input: 4, output: 2 } } });
  expect(estimated.input).toBeUndefined();
  expect(estimated.output).toBeUndefined();
  expect(measured(response(usage('estimated'), { timedOut: true }), undefined).coverage).toBe('estimated');
  expect(measured(response(usage(), { cancelled: true }), undefined).coverage).toBe('partial');
  const priced = measured(response(usage()), {
    first: { input: 2, output: 4 }, second: { input: 3, output: 5 }, unknown: { input: 1, output: 1 },
  });
  expect(priced).toMatchObject({ coverage: 'complete', cost: 0.000047, costSource: 'estimated',
    pricing: { first: { input: 2, output: 4 }, second: { input: 3, output: 5 }, unknown: { input: 1, output: 1 } } });
  expect(measured(response(4), undefined)).toEqual({ durationMs: 12, queueMs: 0, coverage: 'unknown' });

  const clamped = measured(
    response(
      { model: 'unknown', status: 'complete', input: 5, output: 2, cachedInput: 10 },
      { observedModel: 'gemini-helium-high', duration: -5, queueDelayMs: -1 },
    ),
    { 'gemini-helium-high': { input: 2, output: 4, cacheRead: 0.5 } },
  );
  expect(clamped).toMatchObject({
    durationMs: 0, queueMs: 0, observedModel: 'gemini-helium-high',
    cost: 0.000013, costSource: 'estimated',
  });
});
