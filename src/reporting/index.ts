import {
  parseOracleEventDetail,
  type CostTotals,
  type OracleRunSummary,
  type RunFacts,
  type RunSummary,
  type StatusCounts,
} from '../state/read-model.ts';

export type { OracleRunSummary, StatusCounts };

export interface ReportJson {
  readonly runId: string;
  readonly name: string;
  readonly status: string;
  readonly headCommit: string | null;
  readonly error: string | null;
  readonly units: StatusCounts;
  readonly tasks: StatusCounts;
  readonly totals: RunFacts['totals'];
  readonly oracle: OracleRunSummary | null;
  readonly checkpoints: readonly { readonly name: string; readonly stage: number; readonly commit: string }[];
  readonly activeGuidance: readonly { readonly id: number; readonly scope: string; readonly targetId: string | null; readonly body: string }[];
  readonly recentEvents: readonly { readonly id: number; readonly kind: string; readonly target: string | null; readonly createdAt: number }[];
}

function countStatuses(items: readonly { readonly status: string }[]): StatusCounts {
  let done = 0;
  let inProgress = 0;
  let paused = 0;
  let failed = 0;
  let pending = 0;
  for (const item of items) {
    switch (item.status) {
      case 'done':
        done++;
        break;
      case 'running':
      case 'verifying':
      case 'reviewing':
        inProgress++;
        break;
      case 'paused':
        paused++;
        break;
      case 'failed':
        failed++;
        break;
      default:
        pending++;
        break;
    }
  }
  return { total: items.length, done, inProgress, paused, failed, pending };
}

function markdownFence(content: string): string {
  let maxRun = 0;
  let current = 0;
  for (const ch of content) {
    if (ch === '`') {
      current++;
      if (current > maxRun) maxRun = current;
    } else {
      current = 0;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

function isRunSummary(input: RunFacts | RunSummary): input is RunSummary {
  return !Array.isArray(input.units);
}

function summarizeAttemptCosts(attempts: RunFacts['attempts']): CostTotals {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let priced = false;
  for (const attempt of attempts) {
    if (attempt.role) calls++;
    inputTokens += attempt.inputTokens ?? 0;
    outputTokens += attempt.outputTokens ?? 0;
    cacheRead += attempt.cacheRead ?? 0;
    cacheWrite += attempt.cacheWrite ?? 0;
    if (attempt.cost !== null) {
      cost += attempt.cost;
      priced = true;
    }
  }
  return { calls, inputTokens, outputTokens, cacheRead, cacheWrite, cost: priced ? cost : null };
}

function factsToSummary(facts: RunFacts): RunSummary {
  const migrationUnits = facts.units.filter(u => u.stage === 'migration');
  const migrationUnitIds = new Set(migrationUnits.map(u => u.id));
  const migrationTasks = facts.tasks.filter(t => migrationUnitIds.has(t.unitId));
  const oracleUnits = facts.units.filter(u => u.stage === 'oracle');
  const oracleAttempts = facts.attempts.filter(a => a.scope === 'oracle' || a.scope === 'oracle-unit');
  const latestOracleEvent = [...facts.events].reverse().find(e => e.kind === 'oracle') ?? null;
  const detail = latestOracleEvent ? parseOracleEventDetail(latestOracleEvent.detail) : null;
  const oracleTotals = summarizeAttemptCosts(oracleAttempts);
  const hasOracleState = Boolean(
    facts.run.oracleDigest
    || facts.run.oracleHeadCommit
    || oracleUnits.length > 0
    || oracleTotals.calls > 0
    || latestOracleEvent,
  );
  const oracle: OracleRunSummary | null = hasOracleState
    ? {
        action: detail?.action ?? null,
        digest: facts.run.oracleDigest ?? detail?.oracleDigest ?? null,
        headCommit: facts.run.oracleHeadCommit,
        suites: countStatuses(oracleUnits),
        totals: oracleTotals,
        negativeControlExitCode: detail?.negativeControlExitCode ?? null,
        traceability: detail?.traceability ?? null,
      }
    : null;
  return {
    marker: facts.marker,
    run: facts.run,
    units: countStatuses(migrationUnits),
    tasks: countStatuses(migrationTasks),
    totals: facts.totals,
    activeCount: facts.attempts.filter(a => a.status === 'running').length,
    oracle,
    checkpoints: facts.checkpoints,
    activeGuidance: facts.guidance.filter(g => g.active),
    recentEvents: facts.events.slice(-20),
  };
}

function formatReportMarkdown(json: ReportJson): string {
  const { units: unitCounts, tasks: taskCounts, totals } = json;
  const lines = [
    `# Migration Report: ${json.name}`,
    '',
    `- **Run ID:** \`${json.runId}\``,
    `- **Status:** \`${json.status}\``,
    `- **Head Commit:** \`${json.headCommit ?? 'none'}\``,
    `- **Units:** ${unitCounts.done}/${unitCounts.total} done (${unitCounts.inProgress} in progress, ${unitCounts.paused} paused, ${unitCounts.failed} failed, ${unitCounts.pending} pending)`,
    `- **Tasks:** ${taskCounts.done}/${taskCounts.total} done (${taskCounts.inProgress} in progress, ${taskCounts.paused} paused, ${taskCounts.failed} failed, ${taskCounts.pending} pending)`,
    `- **Agent Calls:** ${totals.calls} (${totals.inputTokens} in / ${totals.outputTokens} out, ${totals.cost !== null ? `$${totals.cost.toFixed(4)}` : '-'})`,
  ];
  if (json.oracle) {
    const o = json.oracle;
    lines.push('', '## Oracle');
    lines.push(`- **Action:** \`${o.action ?? 'in-progress'}\``);
    lines.push(`- **Digest:** \`${o.digest ? o.digest.slice(0, 12) : 'none'}\``);
    lines.push(`- **Suites:** ${o.suites.done}/${o.suites.total} done`);
    if (o.negativeControlExitCode !== null) {
      lines.push(`- **Negative Control Exit:** \`${o.negativeControlExitCode}\``);
    }
    if (o.traceability) {
      lines.push(
        `- **Community Coverage:** ${o.traceability.mappedCommunities}/${o.traceability.totalCommunities} communities (${o.traceability.mappedEntryPoints}/${o.traceability.totalEntryPoints} entry points)`,
      );
    }
    lines.push(
      `- **Oracle Agent Calls:** ${o.totals.calls} (${o.totals.inputTokens} in / ${o.totals.outputTokens} out, ${o.totals.cost !== null ? `$${o.totals.cost.toFixed(4)}` : '-'})`,
    );
  }
  if (json.error) {
    const fence = markdownFence(json.error);
    lines.push('', '## Error', '', fence, json.error, fence);
  }
  if (json.checkpoints.length) {
    lines.push('', '## Checkpoints');
    for (const cp of json.checkpoints) {
      lines.push(`- \`${cp.name}\` (stage ${cp.stage}): \`${cp.commit.slice(0, 12)}\``);
    }
  }
  if (json.activeGuidance.length) {
    lines.push('', '## Active Guidance');
    for (const item of json.activeGuidance) {
      const label = item.targetId ? `${item.scope}:${item.targetId}` : item.scope;
      lines.push(`- [#${item.id} ${label}] ${item.body}`);
    }
  }
  if (json.recentEvents.length) {
    lines.push('', '## Recent Events');
    for (const event of json.recentEvents) {
      const target = event.target ? ` (${event.target})` : '';
      lines.push(`- [#${event.id}] \`${event.kind}\`${target} at ${new Date(event.createdAt).toISOString()}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function generateReport(input: RunFacts | RunSummary, format: 'json'): ReportJson;
export function generateReport(input: RunFacts | RunSummary, format?: 'markdown'): string;
export function generateReport(input: RunFacts | RunSummary, format: 'json' | 'markdown' = 'markdown'): ReportJson | string {
  const summary = isRunSummary(input) ? input : factsToSummary(input);
  const json: ReportJson = {
    runId: summary.run.id,
    name: summary.run.name,
    status: summary.run.status,
    headCommit: summary.run.headCommit,
    error: summary.run.error,
    units: summary.units,
    tasks: summary.tasks,
    totals: summary.totals,
    oracle: summary.oracle,
    checkpoints: summary.checkpoints.map(cp => ({ name: cp.name, stage: cp.stage, commit: cp.commit })),
    activeGuidance: summary.activeGuidance.map(g => ({
      id: g.id,
      scope: g.scope,
      targetId: g.targetId,
      body: g.body,
    })),
    recentEvents: summary.recentEvents.map(e => ({
      id: e.id,
      kind: e.kind,
      target: e.target,
      createdAt: e.createdAt,
    })),
  };
  return format === 'json' ? json : formatReportMarkdown(json);
}
