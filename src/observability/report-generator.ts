/**
 * @module observability/report-generator
 *
 * Produces a human-readable Markdown observability report and a
 * machine-readable metrics.json artifact from collected invocation metrics.
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDir, writeJson } from '../util/fs.js';
import type { InvocationMetric, QuarantinedTaskRecord } from '../agents/types.js';
import type { MetricsAggregate } from './metrics-collector.js';

export interface ReportGeneratorOptions {
  /** Phase 4 tasks quarantined during graceful degradation, rendered as a human-handoff section. */
  quarantinedTasks?: readonly QuarantinedTaskRecord[];
}

export class ReportGenerator {
  /**
   * Generate the observability report and metrics artifact.
   *
   * @param metricsDir - directory containing raw metrics (for reference links).
   * @param reportDir - output directory for the report (e.g. `reports/observability`).
   * @param metrics - all invocation metrics.
   * @param aggregates - pre-computed aggregate summary.
   * @param options - optional additional report context (e.g. quarantined tasks).
   */
  async generate(
    _metricsDir: string,
    reportDir: string,
    metrics: InvocationMetric[],
    aggregates: MetricsAggregate,
    options?: ReportGeneratorOptions,
  ): Promise<void> {
    await ensureDir(reportDir);

    const quarantinedTasks = options?.quarantinedTasks ?? [];
    const md = this.buildMarkdown(metrics, aggregates, quarantinedTasks);
    await writeFile(join(reportDir, 'index.md'), md, 'utf-8');
    await writeJson(join(reportDir, 'metrics.json'), {
      metrics,
      aggregates,
      ...(quarantinedTasks.length > 0 ? { quarantinedTasks } : {}),
    });
  }

  // ─── Markdown builder ──────────────────────────────────────────────────

  private buildMarkdown(
    metrics: InvocationMetric[],
    aggregates: MetricsAggregate,
    quarantinedTasks: readonly QuarantinedTaskRecord[],
  ): string {
    const sections: string[] = [];

    sections.push('# Observability Report\n');

    if (quarantinedTasks.length > 0) {
      sections.push(this.buildQuarantinedTasksSection(quarantinedTasks));
    }

    sections.push(this.buildGanttSection(metrics));
    sections.push(this.buildParallelismSection(aggregates));
    sections.push(this.buildCostTokenTable(aggregates));
    sections.push(this.buildRetrySummary(metrics));
    sections.push(this.buildEpochEfficiencySummary(aggregates));

    return sections.join('\n');
  }

  // ─── Quarantined Tasks / Human Handoff ─────────────────────────────────

  private buildQuarantinedTasksSection(
    quarantinedTasks: readonly QuarantinedTaskRecord[],
  ): string {
    const rootCauses = quarantinedTasks.filter(t => t.reason === 'exhausted');
    const upstreamSkipped = quarantinedTasks.filter(t => t.reason === 'upstream-quarantined');

    const dependentsByRoot = new Map<string, string[]>();
    for (const skipped of upstreamSkipped) {
      const list = dependentsByRoot.get(skipped.rootCauseTaskId) ?? [];
      list.push(skipped.taskId);
      dependentsByRoot.set(skipped.rootCauseTaskId, list);
    }

    const lines: string[] = [
      '## Quarantined Tasks / Human Handoff\n',
      '> **Status: PARTIAL** — One or more Phase 4 tasks were quarantined under `options.onTaskExhaustion = "quarantine"`. ' +
        'The migration did **not** complete cleanly and requires manual follow-up for the tasks below.\n',
      `**Total quarantined tasks:** ${quarantinedTasks.length} (${rootCauses.length} root-cause, ${upstreamSkipped.length} transitively skipped dependent(s))\n`,
    ];

    if (rootCauses.length > 0) {
      lines.push('### Root-Cause Quarantined Tasks\n');
      lines.push('| Task ID | Failure Summary | Transitively Skipped Dependents | Quarantined At |');
      lines.push('|---|---|---|---|');
      for (const root of rootCauses) {
        const deps = dependentsByRoot.get(root.taskId) ?? [];
        const depsDisplay = deps.length > 0 ? deps.join(', ') : '_none_';
        const safeSummary = root.summary.replaceAll('|', '\\|').replaceAll('\n', ' ');
        lines.push(`| ${root.taskId} | ${safeSummary} | ${depsDisplay} | ${root.quarantinedAt} |`);
      }
      lines.push('');
    }

    if (upstreamSkipped.length > 0) {
      lines.push('### Transitively Skipped Dependents\n');
      lines.push('| Task ID | Root-Cause Task | Summary | Quarantined At |');
      lines.push('|---|---|---|---|');
      for (const skipped of upstreamSkipped) {
        const safeSummary = skipped.summary.replaceAll('|', '\\|').replaceAll('\n', ' ');
        lines.push(`| ${skipped.taskId} | ${skipped.rootCauseTaskId} | ${safeSummary} | ${skipped.quarantinedAt} |`);
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  // ─── Mermaid Gantt ─────────────────────────────────────────────────────

  private buildGanttSection(metrics: InvocationMetric[]): string {
    if (metrics.length === 0) return '## Agent Invocation Timeline\n\n_No invocations recorded._\n';

    const lines: string[] = [
      '## Agent Invocation Timeline\n',
      '```mermaid',
      'gantt',
      '  title Agent Invocation Timeline',
      '  dateFormat x',
      '  axisFormat %H:%M:%S',
    ];

    // Group by agent type for readability
    const byAgent = new Map<string, InvocationMetric[]>();
    for (const m of metrics) {
      let group = byAgent.get(m.agentType);
      if (!group) {
        group = [];
        byAgent.set(m.agentType, group);
      }
      group.push(m);
    }

    for (const [agent, items] of byAgent) {
      lines.push(`  section ${agent}`);
      for (const m of items) {
        const start = new Date(m.startTime).getTime();
        const end = new Date(m.endTime).getTime();
        const label = m.taskId ? `${m.taskId}` : m.invocationId.slice(0, 8);
        const statusTag = m.status === 'failed' ? 'crit, ' : m.wasRetry ? 'active, ' : '';
        lines.push(`  ${label} :${statusTag}${start}, ${end}`);
      }
    }

    lines.push('```\n');
    return lines.join('\n');
  }

  // ─── Parallelism over time ─────────────────────────────────────────────

  private buildParallelismSection(aggregates: MetricsAggregate): string {
    const lines: string[] = [
      '## Parallelism Over Time\n',
      `**Peak concurrent invocations:** ${aggregates.peakParallelInvocations}\n`,
    ];

    if (aggregates.parallelismOverTime.length > 0) {
      lines.push('| Second (epoch) | Concurrency |');
      lines.push('|---|---|');
      for (const b of aggregates.parallelismOverTime) {
        lines.push(`| ${b.epochSecond} | ${b.concurrency} |`);
      }
    } else {
      lines.push('_No parallelism data._');
    }

    lines.push('');
    return lines.join('\n');
  }

  // ─── Cost / Token breakdown ────────────────────────────────────────────

  private buildCostTokenTable(aggregates: MetricsAggregate): string {
    const lines: string[] = [
      '## Cost & Token Breakdown by Agent Type\n',
      `**Total tokens:** ${aggregates.totalTokens.toLocaleString()}  `,
      `**Total cost:** $${aggregates.totalCost.toFixed(4)}`,
      ...(aggregates.missingUsageCount > 0
        ? [`**Invocations with unavailable usage:** ${aggregates.missingUsageCount}`]
        : []),
      '',
      '| Agent | Invocations | Tokens | Cost (USD) |',
      '|---|---|---|---|',
    ];

    const agents = Object.keys(aggregates.invocationsByAgent).sort();
    for (const agent of agents) {
      const invocations = aggregates.invocationsByAgent[agent] ?? 0;
      const tokens = aggregates.tokensByAgent[agent] ?? 0;
      const cost = aggregates.costByAgent[agent] ?? 0;
      lines.push(`| ${agent} | ${invocations} | ${tokens.toLocaleString()} | $${cost.toFixed(4)} |`);
    }

    lines.push('');
    return lines.join('\n');
  }

  // ─── Retry summary ────────────────────────────────────────────────────

  private buildRetrySummary(metrics: InvocationMetric[]): string {
    const lines: string[] = [
      '## Retry Summary\n',
    ];

    // Group by invocation logical key (agentType + taskId + phase) to show retry chains
    const chains = new Map<string, InvocationMetric[]>();
    for (const m of metrics) {
      const key = `${m.agentType}|${m.taskId}|${m.phase}`;
      let chain = chains.get(key);
      if (!chain) {
        chain = [];
        chains.set(key, chain);
      }
      chain.push(m);
    }

    // Only show chains that include at least one retry
    const retryChains = [...chains.entries()].filter(([, chain]) =>
      chain.some((m) => m.wasRetry),
    );

    if (retryChains.length === 0) {
      lines.push('_No retries recorded._\n');
      return lines.join('\n');
    }

    lines.push('| Agent | Task | Phase | Attempts | Final Status | Failed → Succeeded |');
    lines.push('|---|---|---|---|---|---|');

    for (const [, chain] of retryChains) {
      const sorted = chain.sort((a, b) => a.attemptNumber - b.attemptNumber);
      const first = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      const hadFailure = sorted.some((m) => m.status === 'failed');
      const finalSuccess = last.status === 'success';
      const failedThenSucceeded = hadFailure && finalSuccess;
      lines.push(
        `| ${first.agentType} | ${first.taskId} | ${first.phase} | ${sorted.length} | ${last.status} | ${failedThenSucceeded ? '✅ Yes' : '❌ No'} |`,
      );
    }

    lines.push('');
    return lines.join('\n');
  }

  // ─── Epoch lifecycle / efficiency summary ──────────────────────────────

  private buildEpochEfficiencySummary(aggregates: MetricsAggregate): string {
    const lines: string[] = [
      '## Epoch Lifecycle & Efficiency\n',
      `**Execution mode:** ${aggregates.phase4ExecutionMode}`,
      `**Phase 4 duration:** ${aggregates.phase4DurationMs}ms`,
      `**Completed Phase 4 tasks:** ${aggregates.completedPhase4Tasks}`,
      `**Epochs planned:** ${aggregates.plannedEpochCount}`,
      `**Epochs executed:** ${aggregates.epochCount}`,
      `**Epoch validation runs:** ${aggregates.epochValidationRuns}`,
      `**Convergence iterations:** ${aggregates.epochConvergenceIterations}`,
      `**Convergence failures:** ${aggregates.epochConvergenceFailures}`,
      `**Convergence limit hits:** ${aggregates.epochConvergenceLimitHits}\n`,
      '| Signal | Value |',
      '|---|---|',
      `| Build command runs | ${aggregates.buildCommandRuns} |`,
      `| Test command runs | ${aggregates.testCommandRuns} |`,
      `| Format command runs | ${aggregates.formatCommandRuns} |`,
      `| Lint command runs | ${aggregates.lintCommandRuns} |`,
      `| Command recovery attempts | ${aggregates.commandRecoveryAttempts} |`,
      `| Command infra retries | ${aggregates.commandInfraRetries} |`,
      `| Recovery-loop time (ms) | ${aggregates.recoveryLoopTimeMs} |`,
      `| Build/test invocations per completed task | ${aggregates.buildTestInvocationsPerCompletedTask.toFixed(2)} |`,
      `| Retry volume per completed task | ${aggregates.retryVolumePerCompletedTask.toFixed(2)} |`,
      '',
    ];

    return lines.join('\n');
  }
}
