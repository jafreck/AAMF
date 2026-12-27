import type { AgentResponse, TokenUsage } from '@cadre-dev/framework/agent';
import type { Spec } from '../config.ts';
import type { Usage, UsageCoverage } from '../contracts.ts';

export interface Receipt extends Usage {
  coverage: UsageCoverage;
  simulated?: boolean;
  pricing?: Spec['agents']['costOverrides'];
  durationMs?: number;
  queueMs?: number;
}

export function simulated(usage: Usage): Receipt {
  return {
    ...usage,
    simulated: true,
    coverage: usage.input !== undefined && usage.output !== undefined
      ? 'complete'
      : usage.input !== undefined || usage.output !== undefined
        ? 'partial'
        : 'unknown',
    ...(usage.cost !== undefined && { costSource: 'simulated' }),
  };
}

function unpriced(
  tokens: { cachedInput?: number; cacheWriteInput?: number },
  modelName: string,
  overrides: NonNullable<Receipt['pricing']>,
): boolean {
  if (!Object.hasOwn(overrides, modelName)) return true;
  const price = overrides[modelName];
  return (tokens.cachedInput === undefined && (price.cacheRead ?? price.input) !== price.input)
    || (tokens.cacheWriteInput === undefined && (price.cacheWrite ?? price.input) !== price.input);
}

function modelUsage(rows: NonNullable<TokenUsage['byModel']>): NonNullable<Receipt['byModel']> {
  return Object.fromEntries(Object.entries(rows).map(([name, row]) => [name, {
    input: row.input,
    output: row.output,
    ...(row.cachedInput !== undefined && { cacheRead: row.cachedInput }),
    ...(row.cacheWriteInput !== undefined && { cacheWrite: row.cacheWriteInput }),
  }]));
}

export function measured(response: AgentResponse, overrides: Spec['agents']['costOverrides']): Receipt {
  const usage: Receipt = {
    durationMs: Math.max(0, response.durationMs),
    queueMs: Math.max(0, response.queueDelayMs ?? 0),
    coverage: 'unknown',
  };
  const tokens = response.usage;
  if (response.model) usage.observedModel = response.model;
  else if (tokens?.byModel) {
    const models = Object.keys(tokens.byModel).filter(m => m !== 'unknown');
    if (models.length === 1) usage.observedModel = models[0];
  }
  if (tokens) {
    usage.coverage = tokens.status ?? 'partial';
    if (tokens.byModel) usage.byModel = modelUsage(tokens.byModel);
    if (usage.coverage !== 'estimated') {
      if (tokens.status === 'complete' || tokens.input > 0) usage.input = tokens.input;
      if (tokens.status === 'complete' || tokens.output > 0) usage.output = tokens.output;
      usage.cacheRead = tokens.cachedInput;
      usage.cacheWrite = tokens.cacheWriteInput;
    }
    if (overrides && tokens.status === 'complete') {
      let total = 0;
      const prices: NonNullable<typeof overrides> = {};
      const fallbackModel = !Object.hasOwn(overrides, tokens.model) && response.model
        ? response.model
        : tokens.model;
      for (const [name, row] of Object.entries(tokens.byModel ?? { [fallbackModel]: tokens })) {
        if (unpriced(row, name, overrides)) {
          total = NaN;
          break;
        }
        const price = overrides[name];
        prices[name] = price;
        const { cachedInput: read = 0, cacheWriteInput: write = 0 } = row;
        total += Math.max(0, row.input - read - write) * price.input
          + row.output * price.output
          + read * (price.cacheRead ?? price.input)
          + write * (price.cacheWrite ?? price.input);
      }
      if (Number.isFinite(total)) {
        usage.cost = total / 1_000_000;
        usage.costSource = 'estimated';
        usage.pricing = prices;
      }
    }
  }
  if (usage.cost === undefined && response.costUsd !== undefined) {
    usage.cost = response.costUsd;
    usage.costSource = 'provider';
  }
  if (usage.coverage !== 'estimated' && (response.status === 'cancelled' || response.status === 'timed-out')) {
    usage.coverage = usage.input === undefined && usage.output === undefined ? 'unknown' : 'partial';
  }
  return usage;
}
