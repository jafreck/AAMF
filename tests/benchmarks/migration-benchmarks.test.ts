/**
 * Migration Quality Benchmark Corpus Suite.
 *
 * Runs 5 representative replay-backed migration scenarios and asserts concrete
 * quality, efficiency, and recovery metrics in < 5 seconds total:
 *   1. Small single-unit port
 *   2. Multi-unit DAG with dependencies
 *   3. Wide compilation unit (parallel leaves + integration)
 *   4. Cross-unit API evolution
 *   5. Partial migration & crash-recovery overhead
 */

import { describe, expect, it } from 'vitest';
import {
  runCrashRecoveryBenchmarkScenario,
  runMigrationBenchmarkScenario,
  type BenchmarkScenarioSpec,
  type MigrationBenchmarkMetrics,
} from './migration-benchmark-harness.js';

function assertHealthyBaselineMetrics(metrics: MigrationBenchmarkMetrics): void {
  expect(metrics.completed).toBe(true);
  expect(metrics.parityPassed).toBe(true);
  expect(metrics.acceptedTasks).toBeGreaterThan(0);
  expect(metrics.totalInvocations).toBeGreaterThan(0);
  expect(metrics.invocationsPerAcceptedTask).toBeGreaterThan(0);
  expect(metrics.invocationsPerAcceptedTask).toBeLessThanOrEqual(12);
  expect(metrics.repairAmplification).toBeGreaterThanOrEqual(0);
  expect(metrics.verificationOverheadMs).toBeGreaterThanOrEqual(0);
  expect(metrics.wallTimeMs).toBeGreaterThan(0);
  expect(metrics.costUsd).toBeGreaterThan(0);
  expect(metrics.costPerMigratedLine).toBeGreaterThan(0);
  expect(metrics.costPerMigratedLine).toBeLessThan(0.05);
}

describe('migration quality benchmark corpus', () => {
  it('1. small single-unit port achieves full parity with zero repair amplification', async () => {
    const scenario: BenchmarkScenarioSpec = {
      id: 'small-single-unit',
      files: [
        { path: 'pkg/math.py', symbolName: 'add', estimatedLines: 30 },
        { path: 'pkg/fmt.py', symbolName: 'format_val', calls: ['add'], estimatedLines: 25 },
      ],
      units: [
        {
          id: 'core',
          name: 'Core',
          targetPath: 'packages/core',
          sourceFiles: ['pkg/math.py', 'pkg/fmt.py'],
          dependsOn: [],
        },
      ],
    };

    const { metrics } = await runMigrationBenchmarkScenario(scenario);
    assertHealthyBaselineMetrics(metrics);
    expect(metrics.acceptedTasks).toBeGreaterThanOrEqual(2);
    expect(metrics.repairAmplification).toBe(0);
    expect(metrics.recoveryOverheadInvocations).toBe(0);
  });

  it('2. multi-unit DAG with dependencies converges cleanly across all tiers', async () => {
    const scenario: BenchmarkScenarioSpec = {
      id: 'multi-unit-dag',
      files: [
        { path: 'pkg/base.py', symbolName: 'base_init', estimatedLines: 40 },
        { path: 'pkg/codec.py', symbolName: 'encode', calls: ['base_init'], estimatedLines: 60 },
        { path: 'pkg/crypto.py', symbolName: 'digest', calls: ['base_init'], estimatedLines: 55 },
        { path: 'pkg/cli.py', symbolName: 'cli_main', calls: ['encode', 'digest'], estimatedLines: 45 },
      ],
      units: [
        { id: 'base', name: 'Base', targetPath: 'packages/base', sourceFiles: ['pkg/base.py'], dependsOn: [] },
        { id: 'codec', name: 'Codec', targetPath: 'packages/codec', sourceFiles: ['pkg/codec.py'], dependsOn: ['base'] },
        { id: 'crypto', name: 'Crypto', targetPath: 'packages/crypto', sourceFiles: ['pkg/crypto.py'], dependsOn: ['base'] },
        { id: 'cli', name: 'CLI', targetPath: 'packages/cli', sourceFiles: ['pkg/cli.py'], dependsOn: ['codec', 'crypto'] },
      ],
      concurrency: 3,
    };

    const { metrics } = await runMigrationBenchmarkScenario(scenario);
    assertHealthyBaselineMetrics(metrics);
    expect(metrics.acceptedTasks).toBe(4);
    expect(metrics.repairAmplification).toBe(0);
  });

  it('3. wide compilation unit executes parallel leaves + integration with bounded invocations', async () => {
    const scenario: BenchmarkScenarioSpec = {
      id: 'wide-compilation-unit',
      files: [
        { path: 'pkg/shared.py', symbolName: 'shared_root', estimatedLines: 300 },
        { path: 'pkg/leaf_a.py', symbolName: 'leaf_a', calls: ['shared_root'], estimatedLines: 300 },
        { path: 'pkg/leaf_b.py', symbolName: 'leaf_b', calls: ['shared_root'], estimatedLines: 300 },
        { path: 'pkg/leaf_c.py', symbolName: 'leaf_c', calls: ['shared_root'], estimatedLines: 300 },
      ],
      units: [
        {
          id: 'wide-mod',
          name: 'Wide Module',
          targetPath: 'packages/wide-mod',
          sourceFiles: ['pkg/shared.py', 'pkg/leaf_a.py', 'pkg/leaf_b.py', 'pkg/leaf_c.py'],
          dependsOn: [],
        },
      ],
      concurrency: 3,
      wideUnit: {
        minParallelWidth: 3,
        minEstimatedLines: 1000,
      },
    };

    const { metrics } = await runMigrationBenchmarkScenario(scenario);
    assertHealthyBaselineMetrics(metrics);
    expect(metrics.wideUnitsExecuted).toBe(1);
    expect(metrics.acceptedTasks).toBeGreaterThanOrEqual(4);
    expect(metrics.repairAmplification).toBe(0);
  });

  it('4. cross-unit API evolution resolves additive upstream request with bounded repair amplification', async () => {
    const scenario: BenchmarkScenarioSpec = {
      id: 'cross-unit-api-evolution',
      files: [
        { path: 'pkg/upstream.py', symbolName: 'upstream_core', estimatedLines: 45 },
        { path: 'pkg/downstream.py', symbolName: 'downstream_use', calls: ['upstream_core'], estimatedLines: 45 },
      ],
      units: [
        {
          id: 'upstream',
          name: 'Upstream',
          targetPath: 'packages/upstream',
          sourceFiles: ['pkg/upstream.py'],
          dependsOn: [],
        },
        {
          id: 'downstream',
          name: 'Downstream',
          targetPath: 'packages/downstream',
          sourceFiles: ['pkg/downstream.py'],
          dependsOn: ['upstream'],
        },
      ],
      apiEvolution: {
        requesterUnitId: 'downstream',
        request: {
          targetUnit: 'upstream',
          kind: 'additive',
          reason: 'Downstream requires evolvedHelper export for zero-copy path',
          proposedApi: 'export function evolvedHelper(x: number): number',
        },
        upstreamAddedExport: 'evolvedHelper',
      },
    };

    const { metrics } = await runMigrationBenchmarkScenario(scenario);
    assertHealthyBaselineMetrics(metrics);
    expect(metrics.apiEvolutionsExecuted).toBe(1);
    expect(metrics.acceptedTasks).toBe(2);
    // Bounded repair amplification: only the single additive evolution resolver + downstream retry
    expect(metrics.repairAmplification).toBeGreaterThan(0);
    expect(metrics.repairAmplification).toBeLessThanOrEqual(2);
  });

  it('5. partial migration & crash recovery adds near-zero recovery overhead for already-integrated tasks', async () => {
    const baseScenario: Omit<BenchmarkScenarioSpec, 'injectCrashOnUnit'> = {
      id: 'partial-crash-recovery',
      files: [
        { path: 'pkg/core.py', symbolName: 'core_fn', estimatedLines: 40 },
        { path: 'pkg/mid.py', symbolName: 'mid_fn', calls: ['core_fn'], estimatedLines: 40 },
        { path: 'pkg/app.py', symbolName: 'app_fn', calls: ['mid_fn'], estimatedLines: 40 },
      ],
      units: [
        { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['pkg/core.py'], dependsOn: [] },
        { id: 'mid', name: 'Mid', targetPath: 'packages/mid', sourceFiles: ['pkg/mid.py'], dependsOn: ['core'] },
        { id: 'app', name: 'App', targetPath: 'packages/app', sourceFiles: ['pkg/app.py'], dependsOn: ['mid'] },
      ],
      concurrency: 2,
    };

    const { baseline, recovered } = await runCrashRecoveryBenchmarkScenario(baseScenario, 'app');
    assertHealthyBaselineMetrics(baseline);
    assertHealthyBaselineMetrics(recovered);
    expect(recovered.acceptedTasks).toBe(baseline.acceptedTasks);
    // Already-integrated `core` and `mid` are NEVER re-executed on resume; overhead is strictly <= 1 (the crashed `app` call)
    expect(recovered.recoveryOverheadInvocations).toBeLessThanOrEqual(1);
  });
});
