import { SetupError } from '../errors.ts';
import { isNonEmptyString } from '../util.ts';
import { CLI_SCENARIOS } from './cli.ts';
import { CORE_SCENARIOS } from './core.ts';
import { CORPUS_SCENARIOS } from './corpus.ts';
import { FORMAT_SCENARIOS } from './formats.ts';
import { type Scenario, verifyBidirectionalInterop } from './helpers.ts';
import { SECURITY_SCENARIOS } from './security.ts';
import { STREAMING_SCENARIOS } from './streaming.ts';

export const SCENARIO_CATALOG: readonly Scenario[] = Object.freeze<Scenario[]>([
  ...FORMAT_SCENARIOS,
  ...CORPUS_SCENARIOS,
  ...STREAMING_SCENARIOS,
  ...CORE_SCENARIOS,
  ...CLI_SCENARIOS,
  ...SECURITY_SCENARIOS,
]);

export function selectScenarios(options: {
  caseId?: string;
  unitId?: string;
  category?: string;
  filter?: string;
}): Scenario[] {
  const { caseId, unitId, category, filter } = options;
  if (unitId) {
    const matched = SCENARIO_CATALOG.filter(item => item.unit === unitId);
    if (matched.length === 0) {
      const units = [...new Set(SCENARIO_CATALOG.map(item => item.unit))].sort();
      throw new SetupError(`Unknown oracle unit: ${unitId}; defined units: ${units.join(', ')}`);
    }
    return matched;
  }
  if (category) {
    const matched = SCENARIO_CATALOG.filter(item => item.category === category);
    if (matched.length === 0) {
      const categories = [...new Set(SCENARIO_CATALOG.map(item => item.category))].sort();
      throw new SetupError(`Unknown oracle category: ${category}; defined categories: ${categories.join(', ')}`);
    }
    return matched;
  }
  if (caseId) {
    const found = SCENARIO_CATALOG.find(item => item.id === caseId);
    if (!found) throw new SetupError(`Unknown oracle case: ${caseId}`);
    return [found];
  }
  if (isNonEmptyString(filter)) {
    const exact = SCENARIO_CATALOG.find(item => item.id === filter);
    if (exact) return [exact];
    const byUnit = SCENARIO_CATALOG.filter(item => item.unit === filter);
    if (byUnit.length > 0) return byUnit;
    const byCategory = SCENARIO_CATALOG.filter(item => item.category === filter);
    if (byCategory.length > 0) return byCategory;
    const substring = SCENARIO_CATALOG.filter(item => item.id.includes(filter));
    if (substring.length === 0) throw new SetupError(`Unknown oracle filter: ${filter}`);
    return substring;
  }
  return [...SCENARIO_CATALOG];
}

export { type Scenario, verifyBidirectionalInterop };
export {
  normalizeFormatName,
  normalizeInspectResult,
  parseJsonOutput,
  runProbeInspect,
  stripVolatileFields,
} from './helpers.ts';
export { compareMutationalFuzz } from './security.ts';
export { RSS_DELTA_LIMIT_BYTES, MIN_PLAUSIBLE_RSS_BYTES, RELEASE_STREAM_MAX_MS } from './streaming.ts';
