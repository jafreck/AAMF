import { runDifferentialComparison } from '../harness/differential.ts';
import type { Scenario } from './types.ts';

export const DIFFERENTIAL_SCENARIOS: readonly Scenario[] = [
  {
    id: 'differential-jvm-state-machine',
    suite: 'core',
    tags: ['interop', 'differential', 'fuzz'],
    async run(ctx) {
      return runDifferentialComparison(ctx);
    },
  },
];
