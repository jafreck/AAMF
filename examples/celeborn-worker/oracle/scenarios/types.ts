import type { OracleContext } from '../harness/cluster.ts';

export type ScenarioSuite = 'core' | 'hdfs' | 's3';

export interface Scenario {
  readonly id: string;
  readonly suite: ScenarioSuite;
  readonly tags: readonly string[];
  readonly gate?: boolean;
  readonly mixedOnly?: boolean;
  run(ctx: OracleContext): Promise<string>;
}
