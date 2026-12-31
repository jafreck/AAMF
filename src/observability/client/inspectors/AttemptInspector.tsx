import type { DashboardSnapshot } from '../../model.ts';
import {
  attemptDurationMs,
  formatAttemptKind,
  formatAttemptLabel,
  formatAttemptTarget,
  formatCompactCount,
  formatCost,
  formatDuration,
  shortCommit,
} from '../format.ts';
import {
  CheckMatrix,
  DiagnosticsBox,
  FindingsList,
  InspectorShell,
  MissingEntity,
} from '../inspector-primitives.tsx';
import type { Selection } from '../selection.ts';

function resolveAttemptBackTarget(snapshot: DashboardSnapshot, attemptId: number): Selection {
  const attempt = snapshot.attempts.find(a => a.id === attemptId);
  if (!attempt) return null;
  if (attempt.taskId) return { kind: 'task', id: attempt.taskId };
  if (attempt.unitId) return { kind: 'unit', id: attempt.unitId };
  if (attempt.scope === 'setup') {
    const step = snapshot.setup.steps.find(s => s.attemptId === attempt.id);
    return step ? { kind: 'stage-step', stage: 'setup', id: step.id } : { kind: 'setup' };
  }
  if (attempt.scope === 'finalization') {
    const step = snapshot.finalization.steps.find(s => s.attemptId === attempt.id);
    return step ? { kind: 'stage-step', stage: 'finalization', id: step.id } : { kind: 'finalization' };
  }
  return null;
}

export function AttemptInspector({
  snapshot,
  attemptId,
  nowMs,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly attemptId: number;
  readonly nowMs?: number;
  readonly onSelect: (selection: Selection) => void;
}) {
  const attempt = snapshot.attempts.find(a => a.id === attemptId);
  if (!attempt) {
    return (
      <MissingEntity
        title="Attempt Not Found"
        message={`Attempt #${attemptId} is no longer in the ledger.`}
        onClose={() => onSelect(null)}
      />
    );
  }
  const attemptTarget = formatAttemptTarget(attempt);
  const backTarget = resolveAttemptBackTarget(snapshot, attempt.id);
  const hasFailedCheck = attempt.checks.some(c => !c.passed);
  const totalTokens = (attempt.inputTokens ?? 0) + (attempt.outputTokens ?? 0);
  const hasCache = (attempt.cacheRead ?? 0) > 0 || (attempt.cacheWrite ?? 0) > 0;

  return (
    <InspectorShell
      title={formatAttemptLabel(attempt)}
      actionLabel="Back"
      onAction={() => onSelect(backTarget)}
    >
      <div className="kv tabular-nums">
        <span>Attempt</span><strong>#{attempt.id}</strong>
        <span>Step</span><strong>{formatAttemptKind(attempt.kind)}</strong>
        <span>Target</span><code>{attemptTarget}</code>
        <span>Status</span><strong>{attempt.status}</strong>
        <span>Model</span><code>{attempt.model ?? '-'}</code>
        <span>Duration</span><span>{formatDuration(attemptDurationMs(attempt, nowMs))}</span>
        <span>Tokens</span>
        <span title={`Input ${(attempt.inputTokens ?? 0).toLocaleString()} · Output ${(attempt.outputTokens ?? 0).toLocaleString()}`}>
          {formatCompactCount(totalTokens)}
        </span>
        {hasCache ? (
          <>
            <span>Cache R / W</span>
            <span>{formatCompactCount(attempt.cacheRead ?? 0)} / {formatCompactCount(attempt.cacheWrite ?? 0)}</span>
          </>
        ) : null}
        <span>Cost</span><span>{formatCost(attempt.cost)}</span>
        <span>Result</span><code>{shortCommit(attempt.resultCommit, 12)}</code>
      </div>
      {attempt.summary ? (
        <>
          <h4>Summary</h4>
          <p className="prose">{attempt.summary}</p>
        </>
      ) : null}
      <CheckMatrix title="Invariant Checks" checks={attempt.checks} />
      <FindingsList title="Review Findings" findings={attempt.findings} />
      {!hasFailedCheck ? <DiagnosticsBox text={attempt.diagnostics} /> : null}
    </InspectorShell>
  );
}
