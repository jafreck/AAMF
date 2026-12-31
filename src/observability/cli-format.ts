import type { ConfigurationError } from '../config.ts';
import type { GuidanceRecord } from '../contracts.ts';
import type { CheckpointRecord } from '../state/store.ts';
import type { DashboardSnapshot, PreflightSummary } from './model.ts';
import { formatCompactCount, formatCost, shortCommit } from './model.ts';
import type { LiveRunSummary } from './observations.ts';

export function formatConfigErrorHuman(error: ConfigurationError): string {
  const lines = ['✗ Invalid configuration:'];
  for (const issue of error.issues) {
    const path = issue.path.length ? issue.path.map(String).join('.') : '(root)';
    lines.push(`  - ${path}: ${issue.message}`);
  }
  return lines.join('\n');
}
export function formatPreflightHuman(report: PreflightSummary): string {
  if (!report.ok) {
    return `✗ Preflight failed: ${report.error ?? 'Unknown error'}`;
  }
  const lines = [
    '✓ Preflight passed',
    `  ✓ Node          ${report.node ?? '-'}`,
    `  ✓ Git           ${report.gitVersion ?? '-'}${report.gitInitRequired ? ' (will init repo)' : ''}`,
    `  ✓ Source        ${report.files ?? 0} files · indexers: ${report.indexers?.join(', ') || 'none'}`,
    `  ✓ Target tools  ${report.commands?.join(', ') || 'none'}`,
    `  ✓ Confinement   ${report.confinement ?? 'ok'}`,
    `  ✓ Runtime       ${report.agentRuntime ?? '-'}${report.agentVersion ? ` (${report.agentVersion})` : ''}`,
  ];
  return lines.join('\n');
}

export function formatSnapshotHuman(snapshot: DashboardSnapshot): string {
  if (!snapshot.run) {
    return `Status: ${snapshot.availability} (no migration run recorded)`;
  }
  const unitsDone = snapshot.units.filter(u => u.status === 'done').length;
  const tasksDone = snapshot.tasks.filter(t => t.status === 'done').length;
  const activeCount = snapshot.attempts.filter(a => a.status === 'running').length;
  const totalTokens = snapshot.totals.inputTokens + snapshot.totals.outputTokens;
  const lines = [
    `RAA · ${snapshot.run.name}`,
    `  Status:       ${snapshot.live.active ? `${snapshot.live.phase ?? 'running'} (live)` : snapshot.run.status}`,
    `  Head:         ${shortCommit(snapshot.run.headCommit, 12)}`,
    `  Setup:        ${snapshot.setup.status} (${snapshot.setup.doneCount}/${snapshot.setup.totalCount})`,
    `  Units:        ${unitsDone}/${snapshot.units.length} done`,
    `  Tasks:        ${tasksDone}/${snapshot.tasks.length} done${activeCount ? ` · ${activeCount} active` : ''}`,
    `  Finalization: ${snapshot.finalization.status}${snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? ` · oracle ${snapshot.finalization.oracleStatus}` : ''}`,
    `  Usage:        ${snapshot.totals.calls} calls · ${formatCompactCount(totalTokens)} tokens${snapshot.totals.cost !== null ? ` · ${formatCost(snapshot.totals.cost)}` : ''}`,
  ];
  if (snapshot.run.error) {
    lines.push(`  Error:        ${snapshot.run.error}`);
  }
  return lines.join('\n');
}

export function formatLiveSummaryLine(liveSummary: LiveRunSummary, uiUrl?: string): string {
  const { summary, live, availability } = liveSummary;
  const phase = live.phase ?? summary?.run.status ?? availability;
  const parts = [
    `[${phase}]`,
    summary?.units.total ? `units ${summary.units.done}/${summary.units.total}` : null,
    summary?.tasks.total ? `tasks ${summary.tasks.done}/${summary.tasks.total}` : null,
    summary && summary.activeCount > 0 ? `${summary.activeCount} active` : null,
    summary && summary.totals.cost !== null ? formatCost(summary.totals.cost) : null,
    uiUrl ?? null,
  ].filter((part): part is string => Boolean(part));
  return parts.join(' · ');
}

export function formatGuidanceHuman(records: readonly GuidanceRecord[]): string {
  if (!records.length) return 'No guidance recorded.';
  return records
    .map(g => `#${g.id} [${g.active ? 'active' : 'disabled'}] (${g.scope}${g.targetId ? `:${g.targetId}` : ''}) ${g.body}`)
    .join('\n');
}

export function formatCheckpointHuman(record: CheckpointRecord, action: string): string {
  return `✓ ${action} reached checkpoint ${record.name} (stage ${record.stage}, commit ${shortCommit(record.commit, 10)})`;
}

export function formatDryRunHuman(preview: {
  readonly until: string;
  readonly target: string;
  readonly selectedFiles: number;
  readonly runtime: string;
  readonly concurrency: number;
  readonly status?: string;
}): string {
  return [
    `Dry-run preview (until: ${preview.until})`,
    `  Target:      ${preview.target}`,
    `  Files:       ${preview.selectedFiles}`,
    `  Runtime:     ${preview.runtime} (concurrency ${preview.concurrency})`,
    ...(preview.status ? [`  Run status:  ${preview.status}`] : []),
  ].join('\n');
}
