import type { AgentResult } from '@cadre-dev/framework/runtime';
import type { Usage } from '../contracts.ts';
import type { Spec } from '../spec.ts';

export interface Receipt extends Usage {
  coverage: 'unknown' | 'complete' | 'partial' | 'estimated';
  observedModel?: string;
  simulated?: boolean;
  pricing?: Spec['agents']['costOverrides'];
  costSource?: 'provider' | 'estimated' | 'simulated';
  durationMs?: number;
  queueMs?: number;
}

export function simulated(usage: Usage): Receipt {
  return {
    ...usage, simulated: true,
    coverage: usage.input !== undefined && usage.output !== undefined ? 'complete'
      : usage.input !== undefined || usage.output !== undefined ? 'partial' : 'unknown',
    ...(usage.cost !== undefined && { costSource: 'simulated' }),
  };
}

function unpriced(tokens: { cachedInput?: number; cacheWriteInput?: number }, model: string, overrides: NonNullable<Receipt['pricing']>) {
  if (!Object.hasOwn(overrides, model)) return true;
  const price = overrides[model];
  return (tokens.cachedInput === undefined && (price.cacheRead ?? price.input) !== price.input) ||
    (tokens.cacheWriteInput === undefined && (price.cacheWrite ?? price.input) !== price.input);
}

export function measured(response: AgentResult, overrides: Spec['agents']['costOverrides']): Receipt {
  const usage: Receipt = { durationMs: response.duration, queueMs: response.queueDelayMs ?? 0, coverage: 'unknown' };
  const tokens = response.tokenUsage;
  const envelope = response.rawStdout && !response.events ? JSON.parse(response.rawStdout) : undefined;
  const event = response.events?.findLast(e => e.type === 'assistant.message')?.data;
  const observed = envelope?.model ?? (event && typeof event === 'object' && 'model' in event ? event.model : undefined);
  if (typeof observed === 'string' && observed.trim()) usage.observedModel = observed;
  else if (tokens && typeof tokens === 'object' && tokens.byModel) {
    const models = Object.keys(tokens.byModel).filter(m => m !== 'unknown');
    if (models.length) usage.observedModel = models.join(',');
  }
  if (tokens && typeof tokens === 'object') {
    usage.coverage = tokens.status ?? 'partial';
    // Cadre normalizes absent primary counters to zero on partial receipts.
    if (usage.coverage !== 'estimated') {
      if (tokens.status === 'complete' || tokens.input > 0) usage.input = tokens.input;
      if (tokens.status === 'complete' || tokens.output > 0) usage.output = tokens.output;
      usage.cacheRead = tokens.cachedInput;
      usage.cacheWrite = tokens.cacheWriteInput;
    }
    if (overrides && tokens.status === 'complete') {
      let total = 0;
      const prices: NonNullable<typeof overrides> = {};
      for (const [model, row] of Object.entries(tokens.byModel ?? { [tokens.model]: tokens })) {
        if (unpriced(row, model, overrides)) { total = NaN; break; }
        const price = overrides[model];
        prices[model] = price;
        const { cachedInput: read = 0, cacheWriteInput: write = 0 } = row;
        total += (row.input - read - write) * price.input + row.output * price.output
          + read * (price.cacheRead ?? price.input) + write * (price.cacheWrite ?? price.input);
      }
      if (Number.isFinite(total)) {
        usage.cost = total / 1_000_000;
        usage.costSource = 'estimated';
        usage.pricing = prices;
      }
    }
  }
  const cost = envelope?.total_cost_usd;
  if (usage.cost === undefined && Number.isFinite(cost) && cost >= 0) {
    usage.cost = cost;
    usage.costSource = 'provider';
  }
  if (response.cancelled || response.timedOut) {
    usage.coverage = usage.input === undefined && usage.output === undefined ? 'unknown' : 'partial';
  }
  return usage;
}
