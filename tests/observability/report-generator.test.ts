import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ReportGenerator } from '../../src/observability/report-generator.js';
import type { InvocationMetric } from '../../src/agents/types.js';
import type { MetricsAggregate } from '../../src/observability/metrics-collector.js';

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

function makeAggregates(overrides?: Partial<MetricsAggregate>): MetricsAggregate {
  return {
    totalInvocations: 2,
    invocationsByAgent: { 'code-migrator': 1, 'test-writer': 1 },
    totalRetries: 0,
    retriesByAgent: {},
    retriesByPhase: {},
    totalTokens: 3000,
    totalCost: 0.09,
    totalPromptTokens: 2000,
    totalCompletionTokens: 1000,
    totalFreshInputTokens: 2000,
    totalCachedTokens: 0,
    totalCacheWriteTokens: 0,
    cacheHitRate: 0,
    zeroEditResolverCount: 0,
    wastedRetryTokens: 0,
    duplicateResumeTokens: 0,
    costPerCompletedTask: 0.045,
    tokensPerCompletedTask: 1500,
    runCount: 1,
    byRun: { 'run-001': { invocations: 2, tokens: 3000, costUsd: 0.09, retries: 0 } },
    totalPremiumRequests: 0,
    missingUsageCount: 0,
    tokensByAgent: { 'code-migrator': 1500, 'test-writer': 1500 },
    costByAgent: { 'code-migrator': 0.045, 'test-writer': 0.045 },
    peakParallelInvocations: 2,
    parallelismOverTime: [
      { epochSecond: 1772175600, concurrency: 1 },
      { epochSecond: 1772175601, concurrency: 2 },
    ],
    escalationCount: 0,
    escalationsByTier: {},
    totalEscalationCostUsd: 0,
    retriesAvoidedByRouting: 0,
    phase4ExecutionMode: 'sync-epoch',
    phase4DurationMs: 12000,
    completedPhase4Tasks: 2,
    plannedEpochCount: 2,
    epochCount: 1,
    epochValidationRuns: 1,
    epochConvergenceIterations: 1,
    epochConvergenceFailures: 0,
    epochConvergenceLimitHits: 0,
    buildCommandRuns: 1,
    testCommandRuns: 1,
    formatCommandRuns: 0,
    lintCommandRuns: 0,
    commandRecoveryAttempts: 0,
    commandInfraRetries: 0,
    recoveryLoopTimeMs: 0,
    buildTestInvocationsPerCompletedTask: 1,
    retryVolumePerCompletedTask: 0,
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ReportGenerator', () => {
  let generator: ReportGenerator;
  let tmpDir: string;
  let reportDir: string;
  let metricsDir: string;

  beforeEach(async () => {
    generator = new ReportGenerator();
    tmpDir = await mkdtemp(join(tmpdir(), 'report-test-'));
    reportDir = join(tmpDir, 'reports', 'observability');
    metricsDir = join(tmpDir, 'metrics');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('generate', () => {
    it('should create index.md in the report directory', async () => {
      const metrics = [makeMetric()];
      const aggregates = makeAggregates({ totalInvocations: 1 });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('# Observability Report');
    });

    it('should create metrics.json in the report directory', async () => {
      const metrics = [makeMetric()];
      const aggregates = makeAggregates({ totalInvocations: 1 });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const raw = await readFile(join(reportDir, 'metrics.json'), 'utf-8');
      const parsed = JSON.parse(raw);
      expect(parsed).toHaveProperty('metrics');
      expect(parsed).toHaveProperty('aggregates');
      expect(parsed.metrics).toHaveLength(1);
    });

    it('should include a Mermaid Gantt chart section', async () => {
      const metrics = [
        makeMetric({ agentType: 'code-migrator', taskId: 'task-001' }),
        makeMetric({ agentType: 'test-writer', taskId: 'task-002' }),
      ];
      const aggregates = makeAggregates();
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('```mermaid');
      expect(content).toContain('gantt');
      expect(content).toContain('Agent Invocation Timeline');
    });

    it('should include parallelism over time section', async () => {
      const metrics = [makeMetric()];
      const aggregates = makeAggregates();
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('Parallelism Over Time');
      expect(content).toContain('Peak concurrent invocations');
    });

    it('should include cost/token breakdown table', async () => {
      const metrics = [makeMetric()];
      const aggregates = makeAggregates();
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('Cost & Token Breakdown by Agent Type');
      expect(content).toContain('| Agent | Invocations | Tokens | Cost (USD) |');
    });

    it('should include retry summary table', async () => {
      const metrics = [
        makeMetric({ wasRetry: false, attemptNumber: 1, status: 'failed' }),
        makeMetric({ wasRetry: true, attemptNumber: 2, status: 'success' }),
      ];
      const aggregates = makeAggregates({ totalRetries: 1 });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('Retry Summary');
    });

    it('should include epoch lifecycle and efficiency section', async () => {
      const metrics = [makeMetric()];
      const aggregates = makeAggregates({
        plannedEpochCount: 3,
        epochCount: 2,
        epochValidationRuns: 3,
        epochConvergenceIterations: 4,
        epochConvergenceFailures: 2,
        epochConvergenceLimitHits: 1,
        buildCommandRuns: 3,
        testCommandRuns: 2,
        commandRecoveryAttempts: 1,
        commandInfraRetries: 2,
        recoveryLoopTimeMs: 2500,
        buildTestInvocationsPerCompletedTask: 2.5,
        retryVolumePerCompletedTask: 0.5,
      });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('Epoch Lifecycle & Efficiency');
      expect(content).toContain('Execution mode');
      expect(content).toContain('Epochs planned:** 3');
      expect(content).toContain('Convergence iterations:** 4');
      expect(content).toContain('Convergence failures:** 2');
      expect(content).toContain('Convergence limit hits:** 1');
      expect(content).toContain('| Build command runs | 3 |');
      expect(content).toContain('| Test command runs | 2 |');
      expect(content).toContain('| Recovery-loop time (ms) | 2500 |');
      expect(content).toContain('| Build/test invocations per completed task | 2.50 |');
      expect(content).toContain('| Retry volume per completed task | 0.50 |');
    });

    it('should include wave fields in metrics.json aggregates', async () => {
      const metrics = [makeMetric()];
      const aggregates = makeAggregates({ phase4ExecutionMode: 'sync-epoch' });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const raw = await readFile(join(reportDir, 'metrics.json'), 'utf-8');
      const parsed = JSON.parse(raw);
      expect(parsed.aggregates).toHaveProperty('phase4ExecutionMode', 'sync-epoch');
      expect(parsed.aggregates).toHaveProperty('plannedEpochCount');
      expect(parsed.aggregates).toHaveProperty('epochCount');
      expect(parsed.aggregates).toHaveProperty('buildTestInvocationsPerCompletedTask');
    });

    it('should show "No retries recorded" when there are no retries', async () => {
      const metrics = [makeMetric({ wasRetry: false })];
      const aggregates = makeAggregates({ totalRetries: 0 });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('No retries recorded');
    });

    it('should mark failed invocations as crit in Gantt chart', async () => {
      const metrics = [makeMetric({ status: 'failed' })];
      const aggregates = makeAggregates({ totalInvocations: 1 });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('crit');
    });

    it('should mark retry invocations as active in Gantt chart', async () => {
      const metrics = [makeMetric({ wasRetry: true, status: 'success' })];
      const aggregates = makeAggregates({ totalInvocations: 1 });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('active');
    });

    it('should show "No invocations recorded" when metrics are empty', async () => {
      const metrics: InvocationMetric[] = [];
      const aggregates = makeAggregates({
        totalInvocations: 0,
        parallelismOverTime: [],
        invocationsByAgent: {},
      });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('No invocations recorded');
    });

    it('should clearly represent failed-then-succeeded retry chains', async () => {
      const metrics = [
        makeMetric({
          agentType: 'code-migrator',
          taskId: 'task-001',
          phase: 4,
          attemptNumber: 1,
          wasRetry: false,
          status: 'failed',
          invocationId: 'inv-1',
        }),
        makeMetric({
          agentType: 'code-migrator',
          taskId: 'task-001',
          phase: 4,
          attemptNumber: 2,
          wasRetry: true,
          status: 'success',
          invocationId: 'inv-2',
        }),
      ];
      const aggregates = makeAggregates({ totalRetries: 1 });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('✅ Yes');
    });

    it('should show "No" for retry chains that did not succeed', async () => {
      const metrics = [
        makeMetric({
          agentType: 'code-migrator',
          taskId: 'task-001',
          phase: 4,
          attemptNumber: 1,
          wasRetry: false,
          status: 'failed',
          invocationId: 'inv-1',
        }),
        makeMetric({
          agentType: 'code-migrator',
          taskId: 'task-001',
          phase: 4,
          attemptNumber: 2,
          wasRetry: true,
          status: 'failed',
          invocationId: 'inv-2',
        }),
      ];
      const aggregates = makeAggregates({ totalRetries: 1 });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('❌ No');
    });

    it('should group Gantt sections by agent type', async () => {
      const metrics = [
        makeMetric({ agentType: 'code-migrator', invocationId: 'inv-1' }),
        makeMetric({ agentType: 'test-writer', invocationId: 'inv-2' }),
      ];
      const aggregates = makeAggregates();
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('section code-migrator');
      expect(content).toContain('section test-writer');
    });

    it('should render run-length-encoded concurrency change-point intervals in UTC HH:MM:SS', async () => {
      const metrics = [makeMetric()];
      // 1000s = 00:16:40 UTC, 1001s = 00:16:41, 1002s = 00:16:42, 1003s = 00:16:43
      const aggregates = makeAggregates({
        parallelismOverTime: [
          { epochSecond: 1000, concurrency: 1 },
          { epochSecond: 1001, concurrency: 3 },
          { epochSecond: 1002, concurrency: 3 },
          { epochSecond: 1003, concurrency: 3 },
        ],
      });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('| Interval (UTC) | Concurrency |');
      expect(content).toContain('| 00:16:40 – 00:16:40 (1s) | 1 |');
      expect(content).toContain('| 00:16:41 – 00:16:43 (3s) | 3 |');
    });

    it('should include UTC dates for multi-day parallelism intervals and deduplicate identical epoch seconds', async () => {
      const metrics = [makeMetric()];
      const day1 = Math.floor(Date.parse('2026-01-01T23:59:59Z') / 1000);
      const day3 = Math.floor(Date.parse('2026-01-03T00:00:05Z') / 1000);
      const aggregates = makeAggregates({
        parallelismOverTime: [
          { epochSecond: day1, concurrency: 1 },
          { epochSecond: day1, concurrency: 2 },
          { epochSecond: day3, concurrency: 1 },
        ],
      });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('| 2026-01-01 23:59:59 – 2026-01-01 23:59:59 (1s) | 2 |');
      expect(content).toContain('| 2026-01-03 00:00:05 – 2026-01-03 00:00:05 (1s) | 1 |');
    });

    it('should render Efficiency & Waste Summary, Top 10 Most Expensive Tasks, and Tool Usage & Context Overhead', async () => {
      const metrics = [
        makeMetric({
          taskId: 'task-expensive',
          agentType: 'code-migrator',
          tokensTotal: 50_000,
          costUsd: 1.25,
          durationMs: 12_000,
          turnCount: 6,
          toolCallCount: 10,
          toolCallsByName: { view: 6, edit: 4 },
          contextBytes: 4096,
        }),
        makeMetric({
          taskId: 'task-cheap',
          agentType: 'parity-verifier',
          tokensTotal: 5_000,
          costUsd: 0.10,
          durationMs: 2_000,
          turnCount: 2,
          toolCallCount: 3,
          toolCallsByName: { view: 3 },
          contextBytes: 2048,
        }),
      ];
      const aggregates = makeAggregates({
        totalPromptTokens: 40_000,
        totalCompletionTokens: 15_000,
        totalFreshInputTokens: 10_000,
        totalCachedTokens: 30_000,
        totalCacheWriteTokens: 0,
        cacheHitRate: 0.75,
        wastedRetryTokens: 4_000,
        duplicateResumeTokens: 1_500,
        zeroEditResolverCount: 2,
        costPerCompletedTask: 0.675,
        tokensPerCompletedTask: 27_500,
      });

      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('## Efficiency & Waste Summary');
      expect(content).toContain('| Cache hit rate | 75.0% |');
      expect(content).toContain('| Wasted retry tokens | 4,000 |');
      expect(content).toContain('| Duplicate resume tokens | 1,500 |');
      expect(content).toContain('| Zero-edit resolver count | 2 |');
      expect(content).toContain('## Top 10 Most Expensive Tasks');
      expect(content).toContain('| task-expensive | 1 | 50,000 | $1.2500 |');
      expect(content).toContain('## Tool Usage & Context Overhead by Agent');
      expect(content).toContain('| code-migrator | 6.0 | 10.0 | view(6), edit(4) | 4.0 |');
      expect(content).toContain('| parity-verifier | 2.0 | 3.0 | view(3) | 2.0 |');
    });

    it('should show "No parallelism data" when parallelism buckets are empty', async () => {
      const metrics = [makeMetric()];
      const aggregates = makeAggregates({ parallelismOverTime: [] });
      await generator.generate(metricsDir, reportDir, metrics, aggregates);
      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('No parallelism data');
      expect(content).not.toContain('Quarantined Tasks / Human Handoff');
    });

    it('should render Quarantined Tasks / Human Handoff section and persist quarantinedTasks in metrics.json when tasks are quarantined', async () => {
      const metrics = [makeMetric()];
      const aggregates = makeAggregates();
      const quarantinedTasks = [
        {
          taskId: 'task-001',
          reason: 'exhausted' as const,
          rootCauseTaskId: 'task-001',
          summary: 'code-migrator failed after 3 retries | compile error',
          quarantinedAt: '2026-02-27T06:05:00.000Z',
        },
        {
          taskId: 'task-002',
          reason: 'upstream-quarantined' as const,
          rootCauseTaskId: 'task-001',
          summary: 'Skipped because upstream dependency task-001 was quarantined',
          quarantinedAt: '2026-02-27T06:05:00.000Z',
        },
      ];

      await generator.generate(metricsDir, reportDir, metrics, aggregates, { quarantinedTasks });

      const content = await readFile(join(reportDir, 'index.md'), 'utf-8');
      expect(content).toContain('## Quarantined Tasks / Human Handoff');
      expect(content).toContain('Status: PARTIAL');
      expect(content).toContain('### Root-Cause Quarantined Tasks');
      expect(content).toContain('task-001');
      expect(content).toContain('code-migrator failed after 3 retries \\| compile error');
      expect(content).toContain('### Transitively Skipped Dependents');
      expect(content).toContain('task-002');

      const parsed = JSON.parse(await readFile(join(reportDir, 'metrics.json'), 'utf-8'));
      expect(parsed.quarantinedTasks).toEqual(quarantinedTasks);
    });
  });
});
