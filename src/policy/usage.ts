export interface Sum { total: number | null; samples: number }
export interface Usage { calls: number; input: Sum; output: Sum; cacheRead: Sum; cacheWrite: Sum; cost: Sum }
export interface UsageCall {
  attempt?: number;
  input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; cost: number | null;
}

function total(calls: readonly UsageCall[], key: Exclude<keyof UsageCall, 'attempt'>): Sum {
  const out: Sum = { total: null, samples: 0 };
  for (const call of calls) {
    const value = call[key];
    if (value !== null) {
      out.total = (out.total ?? 0) + value;
      out.samples++;
    }
  }
  return out;
}

export function usage(calls: readonly UsageCall[]): Usage {
  return { calls: calls.length, input: total(calls, 'input'), output: total(calls, 'output'),
    cacheRead: total(calls, 'cacheRead'), cacheWrite: total(calls, 'cacheWrite'), cost: total(calls, 'cost') };
}
