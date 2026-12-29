import { SetupError } from '../client/session.ts';
import { HDFS_SCENARIOS } from './hdfs.ts';
import { LIFECYCLE_SCENARIOS } from './lifecycle.ts';
import { INTEROP_SCENARIOS } from './live.ts';
import { MAP_SCENARIOS } from './map.ts';
import { OBSERVABILITY_SCENARIOS } from './observability.ts';
import { REDUCE_SCENARIOS } from './reduce.ts';
import { REPLICATION_SCENARIOS } from './replication.ts';
import { RESOURCE_SCENARIOS } from './resource.ts';
import { S3_SCENARIOS } from './s3.ts';
import { SECURITY_SCENARIOS } from './security.ts';
import { STORAGE_SCENARIOS } from './storage.ts';
import { TRANSPORT_SCENARIOS } from './transport.ts';
import type { Scenario, ScenarioSuite } from './types.ts';

export type { Scenario, ScenarioSuite };

export const VALID_SUITES: readonly ScenarioSuite[] = ['core', 'hdfs', 's3'];

const byId = new Map<string, Scenario>(
  [
    ...TRANSPORT_SCENARIOS,
    ...REDUCE_SCENARIOS,
    ...MAP_SCENARIOS,
    ...STORAGE_SCENARIOS,
    ...REPLICATION_SCENARIOS,
    ...RESOURCE_SCENARIOS,
    ...LIFECYCLE_SCENARIOS,
    ...SECURITY_SCENARIOS,
    ...OBSERVABILITY_SCENARIOS,
    ...INTEROP_SCENARIOS,
  ].map(s => [s.id, s]),
);

const CORE_ORDER: readonly string[] = [
  'startup-registration-and-malformed-input',
  'transport-fragmented-and-coalesced-frames',
  'reduce-push-commit-fetch-none',
  'reduce-compression-lz4-zstd',
  'reduce-client-split-revive-and-attempts',
  'reduce-sort-subrange-fetch',
  'reduce-sort-spill-empty-and-large',
  'reduce-split-revive-lifecycle',
  'reduce-concurrent-pipelined-push-sort-fetch',
  'reduce-multi-attempt-preservation',
  'reduce-partial-commit-and-mock-failure',
  'fetch-error-paths-and-stream-cleanup',
  'cpp-v2-serde-and-packed-reserve',
  'map-partition-credit-flow',
  'map-partition-segment-granularity',
  'map-partition-jvm-client-and-replica',
  'map-partition-errors-and-segment-replica',
  'memory-hdd-ssd-tiering',
  'storage-disk-monitor-and-routing',
  'replication-two-workers',
  'replication-split-and-error-paths',
  'congestion-control-backpressure',
  'crash-recovery-durability',
  'crash-recovery-uncommitted-and-expired',
  'fault-injection-tcp-rst',
  'fault-injection-commit-push-race',
  'ha-master-failover-and-expiry',
  'graceful-drain-active-slot',
  'worker-events-decommission-recommission',
  'lifecycle-heartbeat-reregister',
  'lifecycle-exit-modes-and-worker-events',
  'tls-pkcs12-transport',
  'tls-negative-rejection',
  'sasl-digest-md5-enforcement',
  'sasl-authz-negative-enforcement',
  'security-tls-plus-sasl-combined',
  'rest-v1-legacy-and-metrics',
  'resource-bounds-backpressure-and-cleanup',
  'memory-pressure-pause-and-resume',
  'master-slots-and-shuffle-expiry',
  'map-partition-master-interop',
  'bidirectional-mixed-replication',
];

export const CORE_SCENARIOS: readonly Scenario[] = CORE_ORDER.map(id => {
  const scenario = byId.get(id);
  if (!scenario) throw new Error(`Missing registered core scenario: ${id}`);
  return scenario;
});

export { HDFS_SCENARIOS, S3_SCENARIOS };

export const ALL_SCENARIOS: readonly Scenario[] = [
  ...CORE_SCENARIOS,
  ...HDFS_SCENARIOS,
  ...S3_SCENARIOS,
];

export const CORE_SCENARIO_IDS: readonly string[] = CORE_SCENARIOS.map(s => s.id);
export const HDFS_SCENARIO_IDS: readonly string[] = HDFS_SCENARIOS.map(s => s.id);
export const S3_SCENARIO_IDS: readonly string[] = S3_SCENARIOS.map(s => s.id);
export const ALL_SCENARIO_IDS: readonly string[] = ALL_SCENARIOS.map(s => s.id);

export interface SelectScenariosOptions {
  suite?: ScenarioSuite;
  caseId?: string;
  tag?: string;
  includeMixedOnly?: boolean;
}

export function selectScenarios(options: SelectScenariosOptions = {}): Scenario[] {
  const pool = options.suite
    ? ALL_SCENARIOS.filter(item => item.suite === options.suite)
    : ALL_SCENARIOS;

  if (options.caseId) {
    const found = pool.find(item => item.id === options.caseId);
    if (!found) {
      const scope = options.suite ? `${options.suite} oracle` : 'oracle';
      throw new SetupError(`Unknown ${scope} case: ${options.caseId}. Valid cases: ${pool.map(s => s.id).join(', ')}`);
    }
    if (found.mixedOnly && !options.includeMixedOnly) {
      throw new SetupError(`Oracle case ${options.caseId} requires a Rust --target <rust-dir>`);
    }
    return [found];
  }
  return pool.filter(item => {
    if (item.mixedOnly && !options.includeMixedOnly) return false;
    if (options.tag && !item.tags.includes(options.tag)) return false;
    return true;
  });
}
