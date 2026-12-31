import type { ConfigurationError } from '../config.ts';
import type { GuidanceRecord, Plan, RewindResult, UndoPreview, UndoResult } from '../contracts.ts';
import type { AttemptRecord, CheckpointRecord } from '../state/store.ts';
import type { DashboardSnapshot, PreflightSummary } from './model.ts';
import { formatCompactCount, formatCost, formatDuration, shortCommit } from './model.ts';
import type { InspectViewEntry, LiveRunSummary } from './observations.ts';

export function formatConfigErrorHuman(error: ConfigurationError): string {
  const lines = ['✗ Invalid configuration:'];
  for (const issue of error.issues) {
    const path = issue.path.length ? issue.path.map(String).join('.') : '(root)';
    lines.push(`  - ${path}: ${issue.message}`);
  }
  return lines.join('\n');
}
function attemptTarget(attempt: AttemptRecord): string {
  if (attempt.taskId) return `task:${attempt.taskId}`;
  if (attempt.unitId) return `unit:${attempt.unitId}`;
  return attempt.scope;
}

function formatAttemptLine(attempt: AttemptRecord): string {
  const model = attempt.model ? ` (${attempt.model})` : '';
  const summary = attempt.summary ? ` · ${attempt.summary}` : '';
  return `#${attempt.id} [${attempt.status}] ${attempt.kind} ${attemptTarget(attempt)}${model} ${formatDuration(attempt.durationMs)} ${formatCost(attempt.cost)}${summary}`;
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
  const oracleLine = snapshot.oracle.active
    ? [
        `  Oracle:       ${snapshot.oracle.status}`,
        snapshot.oracle.action ? ` (${snapshot.oracle.action})` : '',
        snapshot.oracle.digest ? ` · ${shortCommit(snapshot.oracle.digest, 10)}` : '',
        snapshot.oracle.suiteTotal ? ` · ${snapshot.oracle.suiteDone}/${snapshot.oracle.suiteTotal} suites` : '',
        snapshot.oracle.traceability
          ? ` · ${snapshot.oracle.traceability.mappedCommunities}/${snapshot.oracle.traceability.totalCommunities} communities`
          : '',
      ].join('')
    : null;
  const lines = [
    `RAA · ${snapshot.run.name}`,
    `  Status:       ${snapshot.live.active ? `${snapshot.live.phase ?? 'running'} (live)` : snapshot.run.status}`,
    `  Head:         ${shortCommit(snapshot.run.headCommit, 12)}`,
    ...(oracleLine ? [oracleLine] : []),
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

export function formatGuidanceChangeHuman(
  record: GuidanceRecord,
  action: 'added' | 'enabled' | 'disabled',
): string {
  const scope = `${record.scope}${record.targetId ? `:${record.targetId}` : ''}`;
  return `✓ Guidance #${record.id} ${action} (${scope}): ${record.body}`;
}

export function formatCheckpointHuman(record: CheckpointRecord, action: string): string {
  return `✓ ${action} reached checkpoint ${record.name} (stage ${record.stage}, commit ${shortCommit(record.commit, 10)})`;
}

function undoTargetLabel(target: Pick<UndoPreview, 'targetKind' | 'unitId' | 'taskId'>): string {
  return target.targetKind === 'task' && target.taskId
    ? `task:${target.taskId}`
    : `unit:${target.unitId}`;
}

function formatIdList(items: readonly string[]): string {
  return items.length ? items.join(', ') : 'none';
}

export function formatUndoPreviewHuman(preview: UndoPreview): string {
  const target = undoTargetLabel(preview);
  return [
    `Undo preview (${target})`,
    `  Invalidated units (${preview.invalidatedUnits.length}): ${formatIdList(preview.invalidatedUnits)}`,
    `  Invalidated tasks (${preview.invalidatedTasks.length}): ${formatIdList(preview.invalidatedTasks)}`,
    `  Preserved units   (${preview.preservedUnits.length}): ${formatIdList(preview.preservedUnits)}`,
    `  Preserved tasks   (${preview.preservedTasks.length}): ${formatIdList(preview.preservedTasks)}`,
  ].join('\n');
}

export function formatUndoHuman(result: UndoResult): string {
  const target = undoTargetLabel(result);
  const lines = [
    `✓ Undid ${target} (head ${shortCommit(result.head.commit, 10)})`,
    `  Reset:      ${result.invalidatedUnits.length} unit(s), ${result.invalidatedTasks.length} task(s)`,
    `  Preserved:  ${result.preservedUnits.length} unit(s), ${result.preservedTasks.length} task(s)`,
  ];
  if (result.conflictResolved.length) {
    lines.push(`  Conflicts:  ${result.conflictResolved.length} resolved`);
  }
  if (result.archiveRef) {
    lines.push(`  Archived:   ${result.archiveRef}`);
  }
  return lines.join('\n');
}

export function formatRewindHuman(result: RewindResult): string {
  const lines = [
    `✓ Rewound head to ${result.target} (${shortCommit(result.fromCommit, 10)} → ${shortCommit(result.toCommit, 10)})`,
  ];
  if (result.discardedCheckpoints.length) {
    lines.push(`  Discarded:  ${result.discardedCheckpoints.join(', ')}`);
  }
  if (result.archiveRef) {
    lines.push(`  Archived:   ${result.archiveRef}`);
  }
  return lines.join('\n');
}

export function formatReplanHuman(plan: Plan, unitId: string): string {
  const totalTasks = plan.units.reduce((sum, u) => sum + u.tasks.length, 0);
  const unit = plan.units.find(u => u.id === unitId);
  const unitDetail = unit ? ` · ${unitId}: ${unit.tasks.length} task(s)` : '';
  return `✓ Replanned unit ${unitId} (${plan.units.length} unit(s), ${totalTasks} task(s)${unitDetail})`;
}

export function formatAttemptHuman(attempt: AttemptRecord): string {
  const lines = [
    `Attempt #${attempt.id} · ${attempt.kind} [${attempt.status}]`,
    `  Target:   ${attemptTarget(attempt)}`,
    `  Role:     ${attempt.role ?? '-'}${attempt.model ? ` (${attempt.model})` : ''}`,
    `  Duration: ${formatDuration(attempt.durationMs)}`,
    `  Result:   ${shortCommit(attempt.resultCommit, 12)}`,
    `  Cost:     ${formatCost(attempt.cost)}`,
  ];
  if (attempt.summary) lines.push(`  Summary:  ${attempt.summary}`);
  if (attempt.checks.length) {
    lines.push(`  Checks:   ${attempt.checks.map(c => `${c.name}:${c.passed ? 'pass' : 'fail'}`).join(', ')}`);
  }
  if (attempt.findings.length) {
    lines.push(`  Findings: ${attempt.findings.length}`);
  }
  if (attempt.diagnostics) {
    lines.push(`  Diagnostics:\n${attempt.diagnostics}`);
  }
  return lines.join('\n');
}

export function formatInspectViewHuman(entry: InspectViewEntry): string {
  switch (entry.view) {
    case 'units':
      if (!entry.data.length) return 'No units recorded.';
      return entry.data
        .map(u => `${u.id} [${u.status}] root=${u.root} merged=${shortCommit(u.mergedCommit, 8)}${u.needsReverify ? ' (needs-reverify)' : ''} repairs=${u.repairAttempts} reviews=${u.reviewRounds}`)
        .join('\n');
    case 'tasks':
      if (!entry.data.length) return 'No tasks recorded.';
      return entry.data
        .map(t => `${t.id} [${t.status}] (${t.unitId}) commit=${shortCommit(t.commitSha, 8)} attempts=${t.attempts} · ${t.description}`)
        .join('\n');
    case 'guidance':
      return formatGuidanceHuman(entry.data);
    case 'checkpoints':
      if (!entry.data.length) return 'No checkpoints recorded.';
      return entry.data
        .map(cp => `${cp.name} (stage ${cp.stage}) ${shortCommit(cp.commit, 12)}`)
        .join('\n');
    case 'cost': {
      const totalTokens = entry.data.inputTokens + entry.data.outputTokens;
      return [
        `Calls:   ${entry.data.calls}`,
        `Tokens:  ${formatCompactCount(totalTokens)} (in ${formatCompactCount(entry.data.inputTokens)} · out ${formatCompactCount(entry.data.outputTokens)} · cache R ${formatCompactCount(entry.data.cacheRead)} / W ${formatCompactCount(entry.data.cacheWrite)})`,
        `Cost:    ${formatCost(entry.data.cost)}`,
      ].join('\n');
    }
    case 'failures':
      if (!entry.data.length) return 'No failed or paused attempts.';
      return entry.data.map(formatAttemptLine).join('\n');
    case 'attempts':
      if (!entry.data.length) return 'No attempts recorded.';
      return entry.data.map(formatAttemptLine).join('\n');
    case 'events':
      if (!entry.data.length) return 'No events recorded.';
      return entry.data
        .map(e => {
          const target = e.target ? ` ${e.target}` : '';
          const commits = e.fromCommit || e.toCommit ? ` (${shortCommit(e.fromCommit, 8)} → ${shortCommit(e.toCommit, 8)})` : '';
          const archive = e.archiveRef ? ` archive=${e.archiveRef}` : '';
          return `#${e.id} ${e.kind}${target}${commits}${archive}`;
        })
        .join('\n');
  }
}

export function formatDryRunHuman(preview: {
  readonly until: string;
  readonly target: string;
  readonly selectedFiles: number;
  readonly runtime: string;
  readonly concurrency: number;
  readonly status?: string;
  readonly undoPreview?: UndoPreview;
}): string {
  const lines = [
    `Dry-run preview (until: ${preview.until})`,
    `  Target:      ${preview.target}`,
    `  Files:       ${preview.selectedFiles}`,
    `  Runtime:     ${preview.runtime} (concurrency ${preview.concurrency})`,
    ...(preview.status ? [`  Run status:  ${preview.status}`] : []),
  ];
  if (preview.undoPreview) {
    lines.push('', formatUndoPreviewHuman(preview.undoPreview));
  }
  return lines.join('\n');
}
