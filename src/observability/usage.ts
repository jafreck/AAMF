import type { CostSummary, UsageCoverage } from '../workspace/ledger/types.js';

export function formatUsageCoverage(coverage: UsageCoverage): string {
  return `${coverage.complete} complete, ${coverage.partial} partial, ${coverage.unavailable} unavailable, ${coverage.unknown} unknown`
    + (coverage.pending ? `, ${coverage.pending} pending` : '');
}

export function formatInspectCost(cost: CostSummary): string {
  const cache = cost.providerCache;
  const fraction = cache.readFraction === null ? 'unavailable' : `${(100 * cache.readFraction).toFixed(1)}%`;
  const lines = [
    `Invocations: ${cost.invocations} (${formatUsageCoverage(cost.usageCoverage)})`,
    `Recorded tokens: input=${cost.inputTokens} cached=${cost.cachedTokens} cacheWrites=${cost.cacheWriteTokens} output=${cost.outputTokens}`,
    `Estimated cost: $${cost.costUsd.toFixed(4)}`,
    `Provider read fraction: ${fraction} (${cache.readReceipts} covered dispatches; first-call reads unavailable)`,
  ];
  for (const [role, entry] of Object.entries(cost.byRole)) {
    lines.push(`  role ${role}: ${entry.invocations} calls, $${entry.costUsd.toFixed(4)}`);
  }
  for (const [model, entry] of Object.entries(cost.byModel)) {
    lines.push(`  model ${model}: ${entry.inputTokens} input, ${entry.outputTokens} output, $${entry.costUsd.toFixed(4)}`);
  }
  return lines.join('\n');
}
