/**
 * @module observability/metrics-collector
 *
 * Accumulates InvocationMetric records in memory, persists them as
 * append-only JSONL, and computes aggregate summaries for reporting.
 */

import { readFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDir, fileExists, writeJson } from '../util/fs.js';
import type { InvocationMetric } from '../agents/types.js';

// ─── Aggregate Types ─────────────────────────────────────────────────────────

export interface Phase4MetricsSnapshot {
  executionMode: 'per-task' | 'sync-epoch';
  phase4DurationMs: number;
  completedTaskCount: number;
  plannedEpochCount: number;
  epochCount: number;
  epochValidationRuns: number;
  epochConvergenceIterations: number;
  epochConvergenceFailures: number;
  epochConvergenceLimitHits: number;
  buildCommandRuns: number;
  testCommandRuns: number;
  formatCommandRuns: number;
  lintCommandRuns: number;
  commandRecoveryAttempts: number;
  commandInfraRetries: number;
  recoveryLoopTimeMs: number;
}

export interface RunMetricsSummary {
  invocations: number;
  tokens: number;
  costUsd: number;
  retries: number;
}

export interface MetricsAggregate {
  totalInvocations: number;
  invocationsByAgent: Record<string, number>;
  totalRetries: number;
  retriesByAgent: Record<string, number>;
  retriesByPhase: Record<number, number>;
  totalTokens: number;
  totalCost: number;
  /** Total prompt (input) tokens across all invocations. */
  totalPromptTokens: number;
  /** Total completion (output) tokens across all invocations. */
  totalCompletionTokens: number;
  /** Total non-cached, non-cache-write prompt tokens across all invocations. */
  totalFreshInputTokens: number;
  /** Total cached input tokens across all invocations (when available). */
  totalCachedTokens: number;
  /** Total cache-write input tokens across all invocations (when available). */
  totalCacheWriteTokens: number;
  /** Fraction of prompt tokens served from cache (0–1). */
  cacheHitRate: number;
  /** Number of parity-failure-resolver invocations that modified zero files. */
  zeroEditResolverCount: number;
  /** Total tokens spent on retries and failed attempts. */
  wastedRetryTokens: number;
  /** Total tokens spent re-running (phase, agentType, taskId) across different runIds. */
  duplicateResumeTokens: number;
  /** Total cost divided by completed Phase 4 tasks (0 if none completed). */
  costPerCompletedTask: number;
  /** Total tokens divided by completed Phase 4 tasks (0 if none completed). */
  tokensPerCompletedTask: number;
  /** Number of distinct runIds represented in the metrics. */
  runCount: number;
  /** Per-run breakdown keyed by runId. */
  byRun: Record<string, RunMetricsSummary>;
  /** Total premium requests consumed across all invocations (Copilot only, when available). */
  totalPremiumRequests: number;
  /** Number of invocations where structured token usage was unavailable. */
  missingUsageCount: number;
  tokensByAgent: Record<string, number>;
  costByAgent: Record<string, number>;
  peakParallelInvocations: number;
  parallelismOverTime: ParallelismBucket[];
  /** Number of invocations routed to a non-normal tier (heavy or critical). */
  escalationCount: number;
  /** Escalation count broken down by tier. */
  escalationsByTier: Record<string, number>;
  /** Sum of escalationCostUsd across all metrics that carry it. */
  totalEscalationCostUsd: number;
  /** Routed invocations (tier != normal) that succeeded on first attempt. */
  retriesAvoidedByRouting: number;
  /** Phase 4 execution strategy used for this run. */
  phase4ExecutionMode: 'per-task' | 'sync-epoch' | 'unknown';
  /** Total duration of phase 4 in milliseconds. */
  phase4DurationMs: number;
  /** Number of phase 4 tasks marked completed. */
  completedPhase4Tasks: number;
  /** Number of sync-epochs precomputed before execution begins. */
  plannedEpochCount: number;
  /** Number of sync-epochs executed. */
  epochCount: number;
  /** Number of build/test validation passes run at epoch barriers. */
  epochValidationRuns: number;
  /** Total convergence iterations attempted across epochs. */
  epochConvergenceIterations: number;
  /** Number of failed convergence checks before success/limit. */
  epochConvergenceFailures: number;
  /** Number of epochs that hit the convergence iteration cap. */
  epochConvergenceLimitHits: number;
  /** Number of build command invocations in phase 4. */
  buildCommandRuns: number;
  /** Number of test command invocations in phase 4. */
  testCommandRuns: number;
  /** Number of format command invocations. */
  formatCommandRuns: number;
  /** Number of lint command invocations. */
  lintCommandRuns: number;
  /** Number of recovery-loop attempts for build/test failures. */
  commandRecoveryAttempts: number;
  /** Number of infrastructure-only retries for build/test failures. */
  commandInfraRetries: number;
  /** Time spent in build/test recovery loops in milliseconds. */
  recoveryLoopTimeMs: number;
  /** Build/test command invocations per completed phase 4 task. */
  buildTestInvocationsPerCompletedTask: number;
  /** Retry invocations per completed phase 4 task. */
  retryVolumePerCompletedTask: number;
}

export interface ParallelismBucket {
  /** Epoch second (floored) */
  epochSecond: number;
  /** Number of concurrent invocations during this second */
  concurrency: number;
}

// ─── MetricsCollector ────────────────────────────────────────────────────────

const JSONL_FILE = 'invocations.jsonl';
const SUMMARY_FILE = 'summary.json';

export class MetricsCollector {
  private metrics: InvocationMetric[] = [];
  private phase4Snapshot?: Phase4MetricsSnapshot;
  private writeQueue: Promise<void> = Promise.resolve();
  private needsLeadingNewline = false;

  /** Record a single invocation metric into the in-memory store. */
  record(metric: InvocationMetric): void {
    this.metrics.push(metric);
  }

  /** Return all recorded metrics. */
  getMetrics(): InvocationMetric[] {
    return this.metrics;
  }

  /** Return recorded metrics belonging to a specific runId. */
  getMetricsForRun(runId: string): InvocationMetric[] {
    return this.metrics.filter((m) => m.runId === runId);
  }

  /** Lightweight O(N) summary of cumulative cost and cache hit rate for live progress updates. */
  getCostAndCacheSummary(): { totalCost: number; cacheHitRate: number } {
    let totalCost = 0;
    let totalEffectivePromptTokens = 0;
    let totalCachedTokens = 0;
    for (const m of this.metrics) {
      totalCost += m.costUsd;
      const prompt = Math.max(0, m.tokensPrompt);
      const cached = Math.max(0, m.cachedTokens ?? 0);
      const cacheWrite = Math.max(0, m.cacheWriteTokens ?? 0);
      totalCachedTokens += cached;
      totalEffectivePromptTokens += Math.max(prompt, cached + cacheWrite);
    }
    const cacheHitRate = totalEffectivePromptTokens > 0
      ? Math.min(1, totalCachedTokens / totalEffectivePromptTokens)
      : 0;
    return { totalCost, cacheHitRate };
  }

  /** Store phase-4 scheduler/build metrics captured by the orchestrator. */
  setPhase4Snapshot(snapshot: Phase4MetricsSnapshot): void {
    this.phase4Snapshot = snapshot;
  }

  /**
   * Append a recorded metric (defaulting to the last recorded metric) as a single
   * JSON line to `<dir>/metrics/invocations.jsonl`. Serialized to prevent
   * concurrent appends from dropping or duplicating entries.
   */
  async writeJsonl(dir: string, metric?: InvocationMetric): Promise<void> {
    // Capture synchronously before any await so concurrent callers cannot overwrite `last`.
    const entry = metric ?? this.metrics[this.metrics.length - 1];
    if (!entry) return;
    const serialized = JSON.stringify(entry);
    const next = this.writeQueue.then(async () => {
      const metricsDir = join(dir, 'metrics');
      await ensureDir(metricsDir);
      const filePath = join(metricsDir, JSONL_FILE);
      const prefix = this.needsLeadingNewline ? '\n' : '';
      this.needsLeadingNewline = false;
      await appendFile(filePath, `${prefix}${serialized}\n`, 'utf-8');
    });
    this.writeQueue = next.catch(() => undefined);
    await next;
  }

  /**
   * Write `<dir>/metrics/summary.json` with aggregated metrics.
   *
   * @param peakConcurrency - externally-tracked peak concurrency (e.g. from ParallelExecutor).
   *   If provided, it overrides the time-series–derived peak.
   */
  async writeSummary(dir: string, peakConcurrency?: number): Promise<void> {
    const agg = this.getAggregates(peakConcurrency);
    await writeJson(join(dir, 'metrics', SUMMARY_FILE), agg);
  }

  /**
   * Load metrics from an existing JSONL file, populating the in-memory array.
   * Tolerates truncated/corrupt trailing lines left by a crash and lagging or
   * ahead `skipCount` values so resume never fails on metrics log drift.
   *
   * @param dir - progress directory (the file is at `<dir>/metrics/invocations.jsonl`).
   * @param skipCount - number of leading records to skip (for checkpoint resume).
   */
  async loadFromJsonl(
    dir: string,
    skipCount?: number,
  ): Promise<{ totalLines: number; loaded: number; skippedMalformed: number }> {
    const filePath = join(dir, 'metrics', JSONL_FILE);
    if (!(await fileExists(filePath))) {
      return { totalLines: 0, loaded: 0, skippedMalformed: 0 };
    }
    const raw = await readFile(filePath, 'utf-8');
    if (raw.length > 0 && !raw.endsWith('\n')) {
      this.needsLeadingNewline = true;
    }
    const lines = raw.split('\n').filter((l) => l.trim().length > 0);
    const skip = Number.isFinite(skipCount) ? Math.max(0, Math.floor(skipCount!)) : 0;
    const seenIds = new Set<string>(
      this.metrics
        .map((m) => m.invocationId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    let loaded = 0;
    let skippedMalformed = 0;
    for (let i = skip; i < lines.length; i++) {
      try {
        const parsed: unknown = JSON.parse(lines[i]!);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const metric = parsed as InvocationMetric;
          if (typeof metric.invocationId === 'string' && metric.invocationId.length > 0) {
            if (seenIds.has(metric.invocationId)) {
              continue;
            }
            seenIds.add(metric.invocationId);
          }
          this.metrics.push(metric);
          loaded++;
        } else {
          skippedMalformed++;
        }
      } catch {
        // Ignore truncated/corrupt JSONL line from an interrupted append
        skippedMalformed++;
      }
    }
    return { totalLines: lines.length, loaded, skippedMalformed };
  }

  /**
   * Compute aggregate summaries from the in-memory metrics.
   *
   * @param peakConcurrency - optional externally-tracked peak; overrides
   *   the value derived from the parallelism time-series if larger.
   */
  getAggregates(peakConcurrency?: number): MetricsAggregate {
    const invocationsByAgent: Record<string, number> = {};
    const retriesByAgent: Record<string, number> = {};
    const retriesByPhase: Record<number, number> = {};
    const tokensByAgent: Record<string, number> = {};
    const costByAgent: Record<string, number> = {};
    let totalRetries = 0;
    let totalTokens = 0;
    let totalCost = 0;
    let totalPromptTokens = 0;
    let totalEffectivePromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalFreshInputTokens = 0;
    let totalCachedTokens = 0;
    let totalCacheWriteTokens = 0;
    let totalPremiumRequests = 0;
    let missingUsageCount = 0;
    let zeroEditResolverCount = 0;
    let wastedRetryTokens = 0;
    let duplicateResumeTokens = 0;

    const byRun: Record<string, RunMetricsSummary> = {};
    const firstRunByLogicalKey = new Map<string, string>();

    const escalationsByTier: Record<string, number> = {};
    let escalationCount = 0;
    let totalEscalationCostUsd = 0;
    let retriesAvoidedByRouting = 0;

    for (const m of this.metrics) {
      invocationsByAgent[m.agentType] = (invocationsByAgent[m.agentType] ?? 0) + 1;
      tokensByAgent[m.agentType] = (tokensByAgent[m.agentType] ?? 0) + m.tokensTotal;
      costByAgent[m.agentType] = (costByAgent[m.agentType] ?? 0) + m.costUsd;
      totalTokens += m.tokensTotal;
      totalCost += m.costUsd;
      const prompt = Math.max(0, m.tokensPrompt);
      const cached = Math.max(0, m.cachedTokens ?? 0);
      const cacheWrite = Math.max(0, m.cacheWriteTokens ?? 0);
      const effectivePrompt = Math.max(prompt, cached + cacheWrite);
      totalPromptTokens += prompt;
      totalEffectivePromptTokens += effectivePrompt;
      totalCompletionTokens += Math.max(0, m.tokensCompletion);

      totalCachedTokens += cached;
      totalCacheWriteTokens += cacheWrite;
      totalFreshInputTokens += Math.max(0, effectivePrompt - cached - cacheWrite);

      if (m.premiumRequests != null) {
        totalPremiumRequests += m.premiumRequests;
      }
      if (m.tokenUsageSource === 'unavailable') {
        missingUsageCount++;
      }

      if (m.wasRetry) {
        totalRetries++;
        retriesByAgent[m.agentType] = (retriesByAgent[m.agentType] ?? 0) + 1;
        retriesByPhase[m.phase] = (retriesByPhase[m.phase] ?? 0) + 1;
      }

      const isRetryOrFailed = m.wasRetry || m.status === 'failed';
      if (isRetryOrFailed) {
        wastedRetryTokens += m.tokensTotal;
      }

      if (m.agentType === 'parity-failure-resolver' && m.filesModifiedCount === 0) {
        zeroEditResolverCount++;
      }

      if (m.runId) {
        const runEntry = byRun[m.runId] ?? { invocations: 0, tokens: 0, costUsd: 0, retries: 0 };
        runEntry.invocations += 1;
        runEntry.tokens += m.tokensTotal;
        runEntry.costUsd += m.costUsd;
        if (m.wasRetry) runEntry.retries += 1;
        byRun[m.runId] = runEntry;

        const logicalKey = `${m.phase}|${m.agentType}|${m.taskId}`;
        const firstRunId = firstRunByLogicalKey.get(logicalKey);
        if (firstRunId === undefined) {
          firstRunByLogicalKey.set(logicalKey, m.runId);
        } else if (firstRunId !== m.runId && !isRetryOrFailed) {
          duplicateResumeTokens += m.tokensTotal;
        }
      }

      if (m.routingTier && m.routingTier !== 'normal') {
        escalationCount++;
        escalationsByTier[m.routingTier] = (escalationsByTier[m.routingTier] ?? 0) + 1;
        if (m.status === 'success' && m.attemptNumber === 1) {
          retriesAvoidedByRouting++;
        }
      }

      if (m.escalationCostUsd != null) {
        totalEscalationCostUsd += m.escalationCostUsd;
      }
    }

    const cacheHitRate = totalEffectivePromptTokens > 0
      ? Math.min(1, totalCachedTokens / totalEffectivePromptTokens)
      : 0;
    const runCount = Object.keys(byRun).length;

    const parallelismOverTime = this.computeParallelism();
    const timeSeriesPeak = parallelismOverTime.reduce(
      (max, b) => Math.max(max, b.concurrency),
      0,
    );
    const peak = Math.max(timeSeriesPeak, peakConcurrency ?? 0);
    const phase4TaskIds = new Set(
      this.metrics
        .filter(
          (m) => m.phase === 4 && m.taskId.trim().length > 0 && !m.taskId.startsWith('epoch-'),
        )
        .map((m) => m.taskId),
    );
    const completedPhase4Tasks = this.phase4Snapshot?.completedTaskCount ?? phase4TaskIds.size;
    const buildCommandRuns = this.phase4Snapshot?.buildCommandRuns ?? 0;
    const testCommandRuns = this.phase4Snapshot?.testCommandRuns ?? 0;
    const formatCommandRuns = this.phase4Snapshot?.formatCommandRuns ?? 0;
    const lintCommandRuns = this.phase4Snapshot?.lintCommandRuns ?? 0;
    const retryVolumePerCompletedTask = completedPhase4Tasks > 0
      ? totalRetries / completedPhase4Tasks
      : 0;
    const buildTestInvocationsPerCompletedTask = completedPhase4Tasks > 0
      ? (buildCommandRuns + testCommandRuns) / completedPhase4Tasks
      : 0;
    const costPerCompletedTask = completedPhase4Tasks > 0
      ? totalCost / completedPhase4Tasks
      : 0;
    const tokensPerCompletedTask = completedPhase4Tasks > 0
      ? totalTokens / completedPhase4Tasks
      : 0;

    return {
      totalInvocations: this.metrics.length,
      invocationsByAgent,
      totalRetries,
      retriesByAgent,
      retriesByPhase,
      totalTokens,
      totalCost,
      totalPromptTokens,
      totalCompletionTokens,
      totalFreshInputTokens,
      totalCachedTokens,
      totalCacheWriteTokens,
      cacheHitRate,
      zeroEditResolverCount,
      wastedRetryTokens,
      duplicateResumeTokens,
      costPerCompletedTask,
      tokensPerCompletedTask,
      runCount,
      byRun,
      totalPremiumRequests,
      missingUsageCount,
      tokensByAgent,
      costByAgent,
      peakParallelInvocations: peak,
      parallelismOverTime,
      escalationCount,
      escalationsByTier,
      totalEscalationCostUsd,
      retriesAvoidedByRouting,
      phase4ExecutionMode: this.phase4Snapshot?.executionMode ?? 'unknown',
      phase4DurationMs: this.phase4Snapshot?.phase4DurationMs ?? 0,
      completedPhase4Tasks,
      plannedEpochCount: this.phase4Snapshot?.plannedEpochCount ?? 0,
      epochCount: this.phase4Snapshot?.epochCount ?? 0,
      epochValidationRuns: this.phase4Snapshot?.epochValidationRuns ?? 0,
      epochConvergenceIterations: this.phase4Snapshot?.epochConvergenceIterations ?? 0,
      epochConvergenceFailures: this.phase4Snapshot?.epochConvergenceFailures ?? 0,
      epochConvergenceLimitHits: this.phase4Snapshot?.epochConvergenceLimitHits ?? 0,
      buildCommandRuns,
      testCommandRuns,
      formatCommandRuns,
      lintCommandRuns,
      commandRecoveryAttempts: this.phase4Snapshot?.commandRecoveryAttempts ?? 0,
      commandInfraRetries: this.phase4Snapshot?.commandInfraRetries ?? 0,
      recoveryLoopTimeMs: this.phase4Snapshot?.recoveryLoopTimeMs ?? 0,
      buildTestInvocationsPerCompletedTask,
      retryVolumePerCompletedTask,
    };
  }

  // ─── Private helpers ─────────────────────────────────────────────────────

  /**
   * Compute 1-second-bucketed peak concurrency from the startTime/endTime of
   * each metric, jumping over idle gaps so multi-day resumed migrations stay O(active seconds).
   */
  private computeParallelism(): ParallelismBucket[] {
    if (this.metrics.length === 0) return [];

    // Build a sorted event list: +1 at start, -1 at end (min 1ms span for zero-duration metrics)
    const events: Array<{ time: number; delta: number }> = [];
    for (const m of this.metrics) {
      const start = new Date(m.startTime).getTime();
      const rawEnd = new Date(m.endTime).getTime();
      if (!Number.isFinite(start) || !Number.isFinite(rawEnd)) continue;
      const end = rawEnd > start ? rawEnd : start + 1;
      events.push({ time: start, delta: 1 });
      events.push({ time: end, delta: -1 });
    }
    if (events.length === 0) return [];

    // Process end events (-1) before start events (+1) at identical timestamps
    events.sort((a, b) => a.time - b.time || a.delta - b.delta);

    const minSecond = Math.floor(events[0]!.time / 1000);
    const maxSecond = Math.floor(events[events.length - 1]!.time / 1000);

    const result: ParallelismBucket[] = [];
    let concurrency = 0;
    let eventIdx = 0;
    let sec = minSecond;

    while (sec <= maxSecond && (eventIdx < events.length || concurrency > 0)) {
      const bucketStart = sec * 1000;
      const bucketEnd = bucketStart + 1000;

      // Drain invocations ending exactly at or before bucketStart before measuring peak for this second
      while (
        eventIdx < events.length &&
        events[eventIdx]!.time <= bucketStart &&
        events[eventIdx]!.delta < 0
      ) {
        concurrency = Math.max(0, concurrency + events[eventIdx]!.delta);
        eventIdx++;
      }

      let bucketPeak = concurrency;
      while (eventIdx < events.length && events[eventIdx]!.time < bucketEnd) {
        concurrency = Math.max(0, concurrency + events[eventIdx]!.delta);
        if (concurrency > bucketPeak) {
          bucketPeak = concurrency;
        }
        eventIdx++;
      }

      if (bucketPeak > 0) {
        result.push({ epochSecond: sec, concurrency: bucketPeak });
      }

      if (concurrency === 0) {
        if (eventIdx >= events.length) break;
        const nextEventSecond = Math.floor(events[eventIdx]!.time / 1000);
        sec = Math.max(sec + 1, nextEventSecond);
      } else {
        sec++;
      }
    }

    return result;
  }
}
