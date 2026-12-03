import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MetricsCollector } from '../../src/observability/metrics-collector.js';
import type { InvocationMetric } from '../../src/agents/types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMetric(overrides?: Partial<InvocationMetric>): InvocationMetric {
  return {
    runId: 'run-001',
    phase: 4,
    taskId: 'task-001',
    agentType: 'code-migrator',
    invocationId: 'inv-abc-123',
    startTime: '2026-02-27T06:00:00.000Z',
    endTime: '2026-02-27T06:00:05.000Z',
    durationMs: 5000,
    attemptNumber: 1,
    maxAttempts: 3,
    wasRetry: false,
    status: 'success',
    model: 'claude-opus-5.5',
    tokensPrompt: 1000,
    tokensCompletion: 500,
    tokensTotal: 1500,
    costUsd: 0.045,
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('MetricsCollector', () => {
  let collector: MetricsCollector;
  let tmpDir: string;

  beforeEach(async () => {
    collector = new MetricsCollector();
    tmpDir = await mkdtemp(join(tmpdir(), 'metrics-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  // ─── record / getMetrics ──────────────────────────────────────────────

  describe('record', () => {
    it('should add a metric to the in-memory store', () => {
      const metric = makeMetric();
      collector.record(metric);
      expect(collector.getMetrics()).toHaveLength(1);
      expect(collector.getMetrics()[0]).toBe(metric);
    });

    it('should accumulate multiple metrics', () => {
      collector.record(makeMetric({ invocationId: 'inv-1' }));
      collector.record(makeMetric({ invocationId: 'inv-2' }));
      collector.record(makeMetric({ invocationId: 'inv-3' }));
      expect(collector.getMetrics()).toHaveLength(3);
    });
  });

  describe('getMetrics', () => {
    it('should return empty array when no metrics recorded', () => {
      expect(collector.getMetrics()).toEqual([]);
    });
  });

  // ─── writeJsonl ───────────────────────────────────────────────────────

  describe('writeJsonl', () => {
    it('should create metrics directory and JSONL file', async () => {
      collector.record(makeMetric());
      await collector.writeJsonl(tmpDir);
      const content = await readFile(join(tmpDir, 'metrics', 'invocations.jsonl'), 'utf-8');
      expect(content.trim()).not.toBe('');
    });

    it('should write the last metric as a single JSON line', async () => {
      const metric = makeMetric({ invocationId: 'inv-only' });
      collector.record(metric);
      await collector.writeJsonl(tmpDir);
      const content = await readFile(join(tmpDir, 'metrics', 'invocations.jsonl'), 'utf-8');
      const parsed = JSON.parse(content.trim());
      expect(parsed.invocationId).toBe('inv-only');
    });

    it('should append (not overwrite) on subsequent calls', async () => {
      collector.record(makeMetric({ invocationId: 'inv-1' }));
      await collector.writeJsonl(tmpDir);
      collector.record(makeMetric({ invocationId: 'inv-2' }));
      await collector.writeJsonl(tmpDir);

      const content = await readFile(join(tmpDir, 'metrics', 'invocations.jsonl'), 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim().length > 0);
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!).invocationId).toBe('inv-1');
      expect(JSON.parse(lines[1]!).invocationId).toBe('inv-2');
    });

    it('should do nothing when no metrics are recorded', async () => {
      await collector.writeJsonl(tmpDir);
      // No file should be created since there's no metric to write
      await expect(
        readFile(join(tmpDir, 'metrics', 'invocations.jsonl'), 'utf-8'),
      ).rejects.toThrow();
    });
  });

  // ─── writeSummary ─────────────────────────────────────────────────────

  describe('writeSummary', () => {
    it('should write summary.json with aggregate data', async () => {
      collector.record(makeMetric());
      await collector.writeSummary(tmpDir);
      const raw = await readFile(join(tmpDir, 'metrics', 'summary.json'), 'utf-8');
      const summary = JSON.parse(raw);
      expect(summary.totalInvocations).toBe(1);
      expect(summary.totalTokens).toBe(1500);
      expect(summary.totalCost).toBe(0.045);
    });

    it('should write valid JSON with all aggregate fields', async () => {
      collector.record(makeMetric({ wasRetry: true, agentType: 'test-writer' }));
      collector.record(makeMetric({ agentType: 'code-migrator' }));
      await collector.writeSummary(tmpDir);
      const raw = await readFile(join(tmpDir, 'metrics', 'summary.json'), 'utf-8');
      const summary = JSON.parse(raw);
      expect(summary).toHaveProperty('totalInvocations');
      expect(summary).toHaveProperty('invocationsByAgent');
      expect(summary).toHaveProperty('totalRetries');
      expect(summary).toHaveProperty('retriesByAgent');
      expect(summary).toHaveProperty('retriesByPhase');
      expect(summary).toHaveProperty('totalTokens');
      expect(summary).toHaveProperty('totalCost');
      expect(summary).toHaveProperty('tokensByAgent');
      expect(summary).toHaveProperty('costByAgent');
      expect(summary).toHaveProperty('peakParallelInvocations');
      expect(summary).toHaveProperty('parallelismOverTime');
      expect(summary).toHaveProperty('phase4ExecutionMode');
      expect(summary).toHaveProperty('plannedEpochCount');
      expect(summary).toHaveProperty('epochCount');
      expect(summary).toHaveProperty('buildCommandRuns');
      expect(summary).toHaveProperty('testCommandRuns');
      expect(summary).toHaveProperty('recoveryLoopTimeMs');
      expect(summary).toHaveProperty('buildTestInvocationsPerCompletedTask');
      expect(summary).toHaveProperty('retryVolumePerCompletedTask');
    });
  });

  // ─── loadFromJsonl ────────────────────────────────────────────────────

  describe('loadFromJsonl', () => {
    it('should load metrics from existing JSONL file', async () => {
      // Write some metrics manually
      const metricsDir = join(tmpDir, 'metrics');
      await mkdir(metricsDir, { recursive: true });
      const m1 = makeMetric({ invocationId: 'inv-1' });
      const m2 = makeMetric({ invocationId: 'inv-2' });
      await writeFile(
        join(metricsDir, 'invocations.jsonl'),
        JSON.stringify(m1) + '\n' + JSON.stringify(m2) + '\n',
        'utf-8',
      );

      await collector.loadFromJsonl(tmpDir);
      expect(collector.getMetrics()).toHaveLength(2);
      expect(collector.getMetrics()[0]!.invocationId).toBe('inv-1');
      expect(collector.getMetrics()[1]!.invocationId).toBe('inv-2');
    });

    it('should skip the first N records when skipCount is provided', async () => {
      const metricsDir = join(tmpDir, 'metrics');
      await mkdir(metricsDir, { recursive: true });
      const lines = [
        JSON.stringify(makeMetric({ invocationId: 'inv-1' })),
        JSON.stringify(makeMetric({ invocationId: 'inv-2' })),
        JSON.stringify(makeMetric({ invocationId: 'inv-3' })),
      ].join('\n') + '\n';
      await writeFile(join(metricsDir, 'invocations.jsonl'), lines, 'utf-8');

      await collector.loadFromJsonl(tmpDir, 2);
      expect(collector.getMetrics()).toHaveLength(1);
      expect(collector.getMetrics()[0]!.invocationId).toBe('inv-3');
    });

    it('should do nothing when JSONL file does not exist', async () => {
      await collector.loadFromJsonl(tmpDir);
      expect(collector.getMetrics()).toEqual([]);
    });

    it('should handle empty file gracefully', async () => {
      const metricsDir = join(tmpDir, 'metrics');
      await mkdir(metricsDir, { recursive: true });
      await writeFile(join(metricsDir, 'invocations.jsonl'), '', 'utf-8');
      const result = await collector.loadFromJsonl(tmpDir);
      expect(collector.getMetrics()).toEqual([]);
      expect(result).toEqual({ totalLines: 0, loaded: 0, skippedMalformed: 0 });
    });

    it('should load cleanly when skipCount lags invocations.jsonl and skip truncated/corrupt trailing lines', async () => {
      const metricsDir = join(tmpDir, 'metrics');
      await mkdir(metricsDir, { recursive: true });
      const lines = [
        JSON.stringify(makeMetric({ invocationId: 'inv-1' })),
        JSON.stringify(makeMetric({ invocationId: 'inv-2' })),
        JSON.stringify(makeMetric({ invocationId: 'inv-3' })),
        '{"invocationId":"inv-truncated"',
      ].join('\n') + '\n';
      await writeFile(join(metricsDir, 'invocations.jsonl'), lines, 'utf-8');

      // Checkpoint metricsCount lagged behind at 1 while 3 valid + 1 truncated line exist
      const result = await collector.loadFromJsonl(tmpDir, 1);
      expect(collector.getMetrics().map(m => m.invocationId)).toEqual(['inv-2', 'inv-3']);
      expect(result).toEqual({ totalLines: 4, loaded: 2, skippedMalformed: 1 });
    });
  });

  // ─── getAggregates ────────────────────────────────────────────────────

  describe('getAggregates', () => {
    it('should return zero counts for empty collector', () => {
      const agg = collector.getAggregates();
      expect(agg.totalInvocations).toBe(0);
      expect(agg.totalRetries).toBe(0);
      expect(agg.totalTokens).toBe(0);
      expect(agg.totalCost).toBe(0);
      expect(agg.peakParallelInvocations).toBe(0);
      expect(agg.parallelismOverTime).toEqual([]);
      expect(agg.plannedEpochCount).toBe(0);
      expect(agg.epochCount).toBe(0);
      expect(agg.buildCommandRuns).toBe(0);
      expect(agg.buildTestInvocationsPerCompletedTask).toBe(0);
    });

    it('should count invocations by agent', () => {
      collector.record(makeMetric({ agentType: 'code-migrator' }));
      collector.record(makeMetric({ agentType: 'code-migrator' }));
      collector.record(makeMetric({ agentType: 'test-writer' }));
      const agg = collector.getAggregates();
      expect(agg.totalInvocations).toBe(3);
      expect(agg.invocationsByAgent['code-migrator']).toBe(2);
      expect(agg.invocationsByAgent['test-writer']).toBe(1);
    });

    it('should count retries correctly', () => {
      collector.record(makeMetric({ wasRetry: false }));
      collector.record(makeMetric({ wasRetry: true, agentType: 'code-migrator', phase: 4 }));
      collector.record(makeMetric({ wasRetry: true, agentType: 'test-writer', phase: 4 }));
      const agg = collector.getAggregates();
      expect(agg.totalRetries).toBe(2);
      expect(agg.retriesByAgent['code-migrator']).toBe(1);
      expect(agg.retriesByAgent['test-writer']).toBe(1);
      expect(agg.retriesByPhase[4]).toBe(2);
    });

    it('should sum tokens and cost by agent', () => {
      collector.record(makeMetric({ agentType: 'code-migrator', tokensTotal: 1000, costUsd: 0.03 }));
      collector.record(makeMetric({ agentType: 'code-migrator', tokensTotal: 2000, costUsd: 0.06 }));
      collector.record(makeMetric({ agentType: 'test-writer', tokensTotal: 500, costUsd: 0.015 }));
      const agg = collector.getAggregates();
      expect(agg.totalTokens).toBe(3500);
      expect(agg.totalCost).toBeCloseTo(0.105, 6);
      expect(agg.tokensByAgent['code-migrator']).toBe(3000);
      expect(agg.costByAgent['code-migrator']).toBeCloseTo(0.09, 6);
      expect(agg.tokensByAgent['test-writer']).toBe(500);
    });

    it('should use externally-provided peakConcurrency when larger', () => {
      collector.record(makeMetric());
      const agg = collector.getAggregates(10);
      expect(agg.peakParallelInvocations).toBe(10);
    });

    it('should use time-series peak when external peak is smaller', () => {
      // Two overlapping invocations → concurrency = 2
      collector.record(
        makeMetric({
          startTime: '2026-02-27T06:00:00.000Z',
          endTime: '2026-02-27T06:00:05.000Z',
        }),
      );
      collector.record(
        makeMetric({
          startTime: '2026-02-27T06:00:01.000Z',
          endTime: '2026-02-27T06:00:04.000Z',
        }),
      );
      const agg = collector.getAggregates(1);
      expect(agg.peakParallelInvocations).toBeGreaterThanOrEqual(2);
    });

    it('should compute parallelism buckets for overlapping invocations', () => {
      collector.record(
        makeMetric({
          startTime: '2026-02-27T06:00:00.000Z',
          endTime: '2026-02-27T06:00:03.000Z',
        }),
      );
      collector.record(
        makeMetric({
          startTime: '2026-02-27T06:00:01.000Z',
          endTime: '2026-02-27T06:00:02.000Z',
        }),
      );
      const agg = collector.getAggregates();
      expect(agg.parallelismOverTime.length).toBeGreaterThan(0);
      const peakBucket = agg.parallelismOverTime.reduce(
        (max, b) => (b.concurrency > max.concurrency ? b : max),
        { epochSecond: 0, concurrency: 0 },
      );
      expect(peakBucket.concurrency).toBeGreaterThanOrEqual(2);
    });

    it('should return zero routing aggregates when no routing metrics present', () => {
      collector.record(makeMetric());
      const agg = collector.getAggregates();
      expect(agg.escalationCount).toBe(0);
      expect(agg.escalationsByTier).toEqual({});
      expect(agg.totalEscalationCostUsd).toBe(0);
      expect(agg.retriesAvoidedByRouting).toBe(0);
    });

    it('should compute routing aggregates from routed invocations', () => {
      // Normal tier — not counted as escalation
      collector.record(makeMetric({ routingTier: 'normal', attemptNumber: 1, status: 'success' }));
      // Heavy tier, success on first attempt → escalation + retry avoided
      collector.record(
        makeMetric({
          routingTier: 'heavy',
          attemptNumber: 1,
          status: 'success',
          escalationCostUsd: 0.02,
        }),
      );
      // Critical tier, success on first attempt → escalation + retry avoided
      collector.record(
        makeMetric({
          routingTier: 'critical',
          attemptNumber: 1,
          status: 'success',
          escalationCostUsd: 0.05,
        }),
      );
      // Heavy tier, second attempt (retry) → escalation, no retry avoided
      collector.record(
        makeMetric({
          routingTier: 'heavy',
          attemptNumber: 2,
          wasRetry: true,
          status: 'success',
          escalationCostUsd: 0.03,
        }),
      );
      // Critical tier, failed → escalation, no retry avoided
      collector.record(
        makeMetric({
          routingTier: 'critical',
          attemptNumber: 1,
          status: 'failed',
          escalationCostUsd: 0.04,
        }),
      );
      // No routingTier set at all — not counted
      collector.record(makeMetric());

      const agg = collector.getAggregates();
      expect(agg.escalationCount).toBe(4);
      expect(agg.escalationsByTier).toEqual({ heavy: 2, critical: 2 });
      expect(agg.totalEscalationCostUsd).toBeCloseTo(0.14, 6);
      expect(agg.retriesAvoidedByRouting).toBe(2);
    });

    it('should incorporate orchestrator-provided phase 4 epoch snapshot fields', () => {
      collector.record(makeMetric({ phase: 4, taskId: 'task-001', wasRetry: true }));
      collector.record(makeMetric({ phase: 4, taskId: 'task-002', wasRetry: false }));
      collector.setPhase4Snapshot({
        executionMode: 'sync-epoch',
        phase4DurationMs: 9000,
        completedTaskCount: 2,
        plannedEpochCount: 3,
        epochCount: 1,
        epochValidationRuns: 2,
        epochConvergenceIterations: 2,
        epochConvergenceFailures: 1,
        epochConvergenceLimitHits: 0,
        buildCommandRuns: 2,
        testCommandRuns: 1,
        formatCommandRuns: 1,
        lintCommandRuns: 1,
        commandRecoveryAttempts: 1,
        commandInfraRetries: 1,
        recoveryLoopTimeMs: 1200,
      });

      const agg = collector.getAggregates();
      expect(agg.phase4ExecutionMode).toBe('sync-epoch');
      expect(agg.phase4DurationMs).toBe(9000);
      expect(agg.completedPhase4Tasks).toBe(2);
      expect(agg.plannedEpochCount).toBe(3);
      expect(agg.epochCount).toBe(1);
      expect(agg.epochValidationRuns).toBe(2);
      expect(agg.epochConvergenceIterations).toBe(2);
      expect(agg.epochConvergenceFailures).toBe(1);
      expect(agg.buildCommandRuns).toBe(2);
      expect(agg.testCommandRuns).toBe(1);
      expect(agg.formatCommandRuns).toBe(1);
      expect(agg.lintCommandRuns).toBe(1);
      expect(agg.commandRecoveryAttempts).toBe(1);
      expect(agg.commandInfraRetries).toBe(1);
      expect(agg.recoveryLoopTimeMs).toBe(1200);
      expect(agg.buildTestInvocationsPerCompletedTask).toBeCloseTo(1.5, 6);
      expect(agg.retryVolumePerCompletedTask).toBeCloseTo(0.5, 6);
    });

    it('should derive phase 4 completion metrics from non-wave task IDs when no snapshot is set', () => {
      collector.record(makeMetric({ phase: 4, taskId: 'task-001', wasRetry: false }));
      collector.record(makeMetric({ phase: 4, taskId: 'task-001', wasRetry: true }));
      collector.record(makeMetric({ phase: 4, taskId: 'task-002', wasRetry: false }));
      collector.record(makeMetric({ phase: 4, taskId: 'epoch-1', wasRetry: false }));
      collector.record(makeMetric({ phase: 4, taskId: '   ', wasRetry: false }));

      const agg = collector.getAggregates();
      expect(agg.phase4ExecutionMode).toBe('unknown');
      expect(agg.completedPhase4Tasks).toBe(2);
      expect(agg.buildCommandRuns).toBe(0);
      expect(agg.testCommandRuns).toBe(0);
      expect(agg.buildTestInvocationsPerCompletedTask).toBe(0);
      expect(agg.retryVolumePerCompletedTask).toBeCloseTo(0.5, 6);
    });

    it('should count zero escalations when all metrics have normal tier', () => {
      collector.record(makeMetric({ routingTier: 'normal', attemptNumber: 1, status: 'success' }));
      collector.record(makeMetric({ routingTier: 'normal', attemptNumber: 1, status: 'success' }));
      const agg = collector.getAggregates();
      expect(agg.escalationCount).toBe(0);
      expect(agg.escalationsByTier).toEqual({});
      expect(agg.retriesAvoidedByRouting).toBe(0);
    });

    it('should sum escalationCostUsd from all metrics regardless of tier', () => {
      // Normal tier with escalationCostUsd — still summed
      collector.record(
        makeMetric({ routingTier: 'normal', escalationCostUsd: 0.01 }),
      );
      // No routingTier with escalationCostUsd — still summed
      collector.record(makeMetric({ escalationCostUsd: 0.02 }));
      // Heavy tier with escalationCostUsd
      collector.record(
        makeMetric({
          routingTier: 'heavy',
          attemptNumber: 1,
          status: 'success',
          escalationCostUsd: 0.03,
        }),
      );
      const agg = collector.getAggregates();
      expect(agg.totalEscalationCostUsd).toBeCloseTo(0.06, 6);
    });

    it('should not count retriesAvoidedByRouting for cancelled status', () => {
      collector.record(
        makeMetric({
          routingTier: 'heavy',
          attemptNumber: 1,
          status: 'cancelled',
        }),
      );
      const agg = collector.getAggregates();
      expect(agg.escalationCount).toBe(1);
      expect(agg.retriesAvoidedByRouting).toBe(0);
    });

    it('should include routing aggregate fields in writeSummary output', async () => {
      collector.record(
        makeMetric({
          routingTier: 'heavy',
          attemptNumber: 1,
          status: 'success',
          escalationCostUsd: 0.05,
        }),
      );
      await collector.writeSummary(tmpDir);
      const raw = await readFile(join(tmpDir, 'metrics', 'summary.json'), 'utf-8');
      const summary = JSON.parse(raw);
      expect(summary).toHaveProperty('escalationCount', 1);
      expect(summary).toHaveProperty('escalationsByTier');
      expect(summary.escalationsByTier).toEqual({ heavy: 1 });
      expect(summary).toHaveProperty('totalEscalationCostUsd');
      expect(summary.totalEscalationCostUsd).toBeCloseTo(0.05, 6);
      expect(summary).toHaveProperty('retriesAvoidedByRouting', 1);
    });

    it('should compute parallelism of 1 for non-overlapping invocations', () => {
      collector.record(
        makeMetric({
          startTime: '2026-02-27T06:00:00.000Z',
          endTime: '2026-02-27T06:00:01.000Z',
        }),
      );
      collector.record(
        makeMetric({
          startTime: '2026-02-27T06:00:05.000Z',
          endTime: '2026-02-27T06:00:06.000Z',
        }),
      );
      const agg = collector.getAggregates();
      const maxConcurrency = agg.parallelismOverTime.reduce(
        (max, b) => Math.max(max, b.concurrency),
        0,
      );
      expect(maxConcurrency).toBeLessThanOrEqual(1);
    });
  });

  // ─── Cumulative resume dedup, per-run & efficiency metrics (O1 & O3) ──

  describe('deduplication, per-run summaries, and efficiency/waste metrics', () => {
    it('should deduplicate metrics by invocationId across repeated loadFromJsonl(dir, 0) calls', async () => {
      collector.record(makeMetric({ runId: 'run-1', invocationId: 'inv-1', tokensTotal: 1000, costUsd: 0.01 }));
      await collector.writeJsonl(tmpDir);
      collector.record(makeMetric({ runId: 'run-1', invocationId: 'inv-2', tokensTotal: 2000, costUsd: 0.02 }));
      await collector.writeJsonl(tmpDir);
      // Write a duplicate line with inv-2 directly to JSONL
      collector.record(makeMetric({ runId: 'run-1', invocationId: 'inv-2', tokensTotal: 2000, costUsd: 0.02 }));
      await collector.writeJsonl(tmpDir);

      const resumed = new MetricsCollector();
      const firstLoad = await resumed.loadFromJsonl(tmpDir, 0);
      expect(firstLoad.totalLines).toBe(3);
      expect(firstLoad.loaded).toBe(2);
      expect(resumed.getMetrics()).toHaveLength(2);

      // Loading again from 0 must not duplicate already-loaded records
      const secondLoad = await resumed.loadFromJsonl(tmpDir, 0);
      expect(secondLoad.loaded).toBe(0);
      expect(resumed.getMetrics()).toHaveLength(2);
    });

    it('should compute per-run summaries, cache hit rate, wasted retry tokens, duplicate resume tokens, and zero-edit resolver count', () => {
      collector.record(makeMetric({
        runId: 'run-1',
        invocationId: 'inv-1',
        phase: 4,
        taskId: 'task-001',
        agentType: 'code-migrator',
        status: 'failed',
        wasRetry: false,
        tokensPrompt: 1000,
        tokensCompletion: 200,
        tokensTotal: 1200,
        cachedTokens: 600,
        cacheWriteTokens: 100,
        costUsd: 0.05,
      }));
      collector.record(makeMetric({
        runId: 'run-1',
        invocationId: 'inv-2',
        phase: 4,
        taskId: 'task-001',
        agentType: 'parity-failure-resolver',
        status: 'success',
        wasRetry: true,
        invocationReason: 'parity-recovery',
        filesModifiedCount: 0,
        tokensPrompt: 1000,
        tokensCompletion: 300,
        tokensTotal: 1300,
        cachedTokens: 800,
        costUsd: 0.04,
      }));
      // Resumed run re-executes (phase 4, code-migrator, task-001)
      collector.record(makeMetric({
        runId: 'run-2',
        invocationId: 'inv-3',
        phase: 4,
        taskId: 'task-001',
        agentType: 'code-migrator',
        status: 'success',
        wasRetry: false,
        tokensPrompt: 2000,
        tokensCompletion: 500,
        tokensTotal: 2500,
        cachedTokens: 1000,
        costUsd: 0.11,
      }));

      const agg = collector.getAggregates();
      expect(agg.runCount).toBe(2);
      expect(agg.byRun['run-1']).toEqual({ invocations: 2, tokens: 2500, costUsd: 0.09, retries: 1 });
      expect(agg.byRun['run-2']).toEqual({ invocations: 1, tokens: 2500, costUsd: 0.11, retries: 0 });
      expect(collector.getMetricsForRun('run-2')).toHaveLength(1);

      expect(agg.totalPromptTokens).toBe(4000);
      expect(agg.totalCompletionTokens).toBe(1000);
      expect(agg.totalCachedTokens).toBe(2400);
      expect(agg.totalCacheWriteTokens).toBe(100);
      expect(agg.totalFreshInputTokens).toBe(1500);
      expect(agg.cacheHitRate).toBeCloseTo(2400 / 4000, 10);
      expect(agg.zeroEditResolverCount).toBe(1);
      // inv-1 (failed: 1200) + inv-2 (wasRetry: 1300) = 2500
      expect(agg.wastedRetryTokens).toBe(2500);
      // inv-3 re-ran (4, code-migrator, task-001) in run-2 after run-1
      expect(agg.duplicateResumeTokens).toBe(2500);
      expect(agg.costPerCompletedTask).toBeCloseTo(0.20, 10);
      expect(agg.tokensPerCompletedTask).toBe(5000);

      const quick = collector.getCostAndCacheSummary();
      expect(quick.totalCost).toBeCloseTo(0.20, 10);
      expect(quick.cacheHitRate).toBeCloseTo(0.6, 10);
    });

    it('should not double-count retry/failed invocations in duplicateResumeTokens and should ignore undefined filesModifiedCount', () => {
      collector.record(makeMetric({
        runId: 'run-1',
        invocationId: 'inv-1',
        phase: 4,
        taskId: 'task-001',
        agentType: 'code-migrator',
        status: 'failed',
        wasRetry: false,
        tokensTotal: 1000,
      }));
      // Retry in run-2 for the same logical key should count only in wastedRetryTokens, not duplicateResumeTokens
      collector.record(makeMetric({
        runId: 'run-2',
        invocationId: 'inv-2',
        phase: 4,
        taskId: 'task-001',
        agentType: 'code-migrator',
        status: 'success',
        wasRetry: true,
        tokensTotal: 2000,
      }));
      // Resolver without filesModifiedCount must NOT be counted as zero-edit
      collector.record(makeMetric({
        runId: 'run-2',
        invocationId: 'inv-3',
        phase: 4,
        taskId: 'task-001',
        agentType: 'parity-failure-resolver',
        status: 'success',
        wasRetry: true,
        tokensTotal: 500,
      }));

      const agg = collector.getAggregates();
      expect(agg.wastedRetryTokens).toBe(3500);
      expect(agg.duplicateResumeTokens).toBe(0);
      expect(agg.wastedRetryTokens + agg.duplicateResumeTokens).toBeLessThanOrEqual(agg.totalTokens);
      expect(agg.zeroEditResolverCount).toBe(0);
    });

    it('should handle cachedTokens > tokensPrompt consistently in getAggregates and getCostAndCacheSummary', () => {
      collector.record(makeMetric({
        invocationId: 'inv-anom',
        tokensPrompt: 500,
        cachedTokens: 1000,
        tokensCompletion: 100,
        tokensTotal: 600,
        costUsd: 0.01,
      }));
      collector.record(makeMetric({
        invocationId: 'inv-norm',
        tokensPrompt: 1500,
        cachedTokens: 0,
        tokensCompletion: 100,
        tokensTotal: 1600,
        costUsd: 0.02,
      }));

      const agg = collector.getAggregates();
      // effectivePrompt = max(500, 1000) + 1500 = 2500 -> cacheHitRate = 1000 / 2500 = 0.4
      expect(agg.cacheHitRate).toBeCloseTo(0.4, 10);
      expect(agg.totalFreshInputTokens).toBe(1500);
      expect(collector.getCostAndCacheSummary().cacheHitRate).toBeCloseTo(0.4, 10);
    });

    it('should serialize concurrent writeJsonl calls without dropping entries and recover after truncated line lacking newline', async () => {
      const metricsDir = join(tmpDir, 'metrics');
      await mkdir(metricsDir, { recursive: true });
      await writeFile(
        join(metricsDir, 'invocations.jsonl'),
        `${JSON.stringify(makeMetric({ invocationId: 'inv-prev', tokensTotal: 100 }))}\n{"invocationId":"inv-trunc"`,
        'utf-8',
      );

      const resumed = new MetricsCollector();
      const loaded = await resumed.loadFromJsonl(tmpDir, 0);
      expect(loaded).toEqual({ totalLines: 2, loaded: 1, skippedMalformed: 1 });

      const m1 = makeMetric({ invocationId: 'inv-p1', tokensTotal: 200 });
      const m2 = makeMetric({ invocationId: 'inv-p2', tokensTotal: 300 });
      const m3 = makeMetric({ invocationId: 'inv-p3', tokensTotal: 400 });
      resumed.record(m1);
      resumed.record(m2);
      resumed.record(m3);
      await Promise.all([
        resumed.writeJsonl(tmpDir, m1),
        resumed.writeJsonl(tmpDir, m2),
        resumed.writeJsonl(tmpDir, m3),
      ]);

      const reloaded = new MetricsCollector();
      await reloaded.loadFromJsonl(tmpDir, 0);
      expect(reloaded.getMetrics().map((m) => m.invocationId)).toEqual([
        'inv-prev',
        'inv-p1',
        'inv-p2',
        'inv-p3',
      ]);
    });

    it('should handle zero-duration, sub-second, and multi-day gap invocations cleanly in computeParallelism', () => {
      collector.record(makeMetric({
        invocationId: 'inv-zero',
        startTime: '2026-01-01T00:00:00.000Z',
        endTime: '2026-01-01T00:00:00.000Z',
      }));
      collector.record(makeMetric({
        invocationId: 'inv-day5',
        startTime: '2026-01-06T00:00:00.100Z',
        endTime: '2026-01-06T00:00:00.400Z',
      }));

      const agg = collector.getAggregates();
      // Should only emit the 2 active seconds, NOT 432,000 idle buckets
      expect(agg.parallelismOverTime).toHaveLength(2);
      expect(agg.parallelismOverTime[0]!.concurrency).toBe(1);
      expect(agg.parallelismOverTime[1]!.concurrency).toBe(1);
      expect(agg.peakParallelInvocations).toBe(1);
    });
  });
});
