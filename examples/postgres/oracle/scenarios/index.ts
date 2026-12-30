import { SetupError } from '../errors.ts';
import type { Scenario } from '../types.ts';
import { isNonEmptyString } from '../util.ts';
import { FUZZING_SCENARIOS } from './fuzzing.ts';
import { ISOLATION_SCENARIOS } from './isolation.ts';
import { REFERENCE_SUITE_SCENARIOS } from './reference-suites.ts';
import { SQL_AND_SLT_SCENARIOS } from './sql-and-slt.ts';
import { STORAGE_SCENARIOS } from './storage.ts';
import { WIRE_SCENARIOS } from './wire.ts';

export const SCENARIO_CATALOG: readonly Scenario[] = Object.freeze<Scenario[]>([
  ...WIRE_SCENARIOS,
  ...REFERENCE_SUITE_SCENARIOS,
  ...SQL_AND_SLT_SCENARIOS,
  ...ISOLATION_SCENARIOS,
  ...STORAGE_SCENARIOS,
  ...FUZZING_SCENARIOS,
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
