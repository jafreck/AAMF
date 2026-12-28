import type { OracleContext } from '../harness/cluster.ts';

export type ScenarioSuite = 'core' | 'hdfs' | 's3' | 'live';

export interface Scenario {
  readonly id: string;
  readonly suite: ScenarioSuite;
  readonly tags: readonly string[];
  readonly gate?: boolean;
  readonly mixedOnly?: boolean;
  readonly needsMockS3?: boolean;
  run(ctx: OracleContext): Promise<string>;
}
