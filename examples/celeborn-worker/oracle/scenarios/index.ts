import { SetupError } from '../client/session.ts';
import { HARDENING_SCENARIOS } from './hardening.ts';
import { HDFS_SCENARIOS } from './hdfs.ts';
import { LIFECYCLE_SCENARIOS } from './lifecycle.ts';
import { LIVE_SCENARIOS } from './live.ts';
import { MAP_SCENARIOS } from './map.ts';
import { OBSERVABILITY_SCENARIOS } from './observability.ts';
import { REDUCE_SCENARIOS } from './reduce.ts';
import { REPLICATION_SCENARIOS } from './replication.ts';
import { S3_SCENARIOS } from './s3.ts';
import { SECURITY_SCENARIOS } from './security.ts';
import { STORAGE_SCENARIOS } from './storage.ts';
import { TRANSPORT_SCENARIOS } from './transport.ts';
import type { Scenario, ScenarioSuite } from './types.ts';

export type { Scenario, ScenarioSuite };

const byId = new Map<string, Scenario>(
  [
    ...TRANSPORT_SCENARIOS,
    ...REDUCE_SCENARIOS,
    ...MAP_SCENARIOS,
    ...STORAGE_SCENARIOS,
    ...REPLICATION_SCENARIOS,
    ...LIFECYCLE_SCENARIOS,
    ...SECURITY_SCENARIOS,
    ...OBSERVABILITY_SCENARIOS,
  ].map(s => [s.id, s]),
);

const CORE_ORDER: readonly string[] = [
  'startup-registration-and-malformed-input',
  'transport-fragmented-and-coalesced-frames',
  'reduce-push-commit-fetch-none',
  'reduce-compression-lz4-zstd',
  'reduce-sort-subrange-fetch',
  'reduce-split-revive-lifecycle',
  'reduce-concurrent-pipelined-push-sort-fetch',
  'reduce-multi-attempt-preservation',
  'reduce-partial-commit-and-mock-failure',
  'fetch-error-paths-and-stream-cleanup',
  'cpp-v2-serde-and-packed-reserve',
  'map-partition-credit-flow',
  'map-partition-segment-granularity',
  'memory-hdd-ssd-tiering',
  'storage-disk-monitor-and-routing',
  'storage-memory-eviction-to-s3',
  'replication-two-workers',
  'replication-split-and-error-paths',
  'crash-recovery-durability',
  'fault-injection-tcp-rst',
  'fault-injection-commit-push-race',
  'fault-injection-sigkill-active-write',
  'ha-master-failover-and-expiry',
  'graceful-drain-active-slot',
  'worker-events-decommission-recommission',
  'lifecycle-heartbeat-reregister',
  'lifecycle-worker-events-graceful-and-immediately',
  'lifecycle-http-decommission-and-legacy-exit',
  'tls-pkcs12-transport',
  'sasl-digest-md5-enforcement',
  'security-tls-plus-sasl-combined',
  'rest-v1-legacy-and-metrics',
  'remote-storage-s3-multipart',
  'remote-storage-oss-multipart',
  'congestion-control-backpressure',
  'exit-modes-and-cli-flags',
];

export const CORE_SCENARIOS: readonly Scenario[] = CORE_ORDER.map(id => {
  const scenario = byId.get(id);
  if (!scenario) throw new Error(`Missing registered core scenario: ${id}`);
  return scenario;
});

export { HARDENING_SCENARIOS, HDFS_SCENARIOS, LIVE_SCENARIOS, S3_SCENARIOS };

export const CORE_SCENARIO_IDS: readonly string[] = CORE_SCENARIOS.map(s => s.id);
export const HARDENING_SCENARIO_IDS: readonly string[] = HARDENING_SCENARIOS.map(s => s.id);
export const HDFS_SCENARIO_IDS: readonly string[] = HDFS_SCENARIOS.map(s => s.id);
export const LIVE_SCENARIO_IDS: readonly string[] = LIVE_SCENARIOS.map(s => s.id);
export const S3_SCENARIO_IDS: readonly string[] = S3_SCENARIOS.map(s => s.id);

export interface SelectScenariosOptions {
  caseId?: string;
  tag?: string;
  includeHardening?: boolean;
  includeMixedOnly?: boolean;
}

export function selectScenarios(suite: ScenarioSuite, options: SelectScenariosOptions = {}): Scenario[] {
  const pool =
    suite === 'hdfs'
      ? HDFS_SCENARIOS
      : suite === 'live'
        ? LIVE_SCENARIOS
        : suite === 's3'
          ? S3_SCENARIOS
          : suite === 'hardening'
            ? HARDENING_SCENARIOS
            : options.includeHardening
              ? [...CORE_SCENARIOS, ...HARDENING_SCENARIOS]
              : CORE_SCENARIOS;
  const label =
    suite === 'hdfs'
      ? 'HDFS oracle'
      : suite === 'live'
        ? 'live oracle'
        : suite === 's3'
          ? 'S3 oracle'
          : suite === 'hardening'
            ? 'hardening oracle'
            : 'oracle';
  if (options.caseId) {
    const found = pool.find(item => item.id === options.caseId);
    if (!found) {
      throw new SetupError(`Unknown ${label} case: ${options.caseId}. Valid cases: ${pool.map(s => s.id).join(', ')}`);
    }
    if (found.mixedOnly && !options.includeMixedOnly) {
      throw new SetupError(`Live oracle case ${options.caseId} requires --target <rust-dir>`);
    }
    return [found];
  }
  return pool.filter(item => {
    if (item.mixedOnly && !options.includeMixedOnly) return false;
    if (options.tag && !item.tags.includes(options.tag)) return false;
    return true;
  });
}
