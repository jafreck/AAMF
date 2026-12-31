import type { DashboardSnapshot, DashboardStageStep } from '../../model.ts';
import { formatCost, formatDuration, formatOracleStatus, latestReviewFindings, shortCommit } from '../format.ts';
import {
  AttemptList,
  CheckMatrix,
  DiagnosticsBox,
  FindingsList,
  InspectorShell,
  StageStepList,
} from '../inspector-primitives.tsx';
import type { Selection } from '../selection.ts';

export function SetupInspector({
  snapshot,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly onSelect: (selection: Selection) => void;
}) {
  const setupAttempts = snapshot.attempts.filter(a => a.scope === 'setup').reverse();
  return (
    <InspectorShell title="Setup (Stages 0–2)" actionLabel="Close" onAction={() => onSelect(null)}>
      <div className="kv tabular-nums">
        <span>Status</span><strong>{snapshot.setup.status}</strong>
        <span>Steps</span><strong>{snapshot.setup.doneCount}/{snapshot.setup.totalCount}</strong>
        <span>Repairs</span><span>{snapshot.setup.repairCount}</span>
        <span>Cost</span><span>{formatCost(snapshot.setup.cost)}</span>
      </div>
      <StageStepList title="Pipeline Steps" stage="setup" steps={snapshot.setup.steps} onSelect={onSelect} />
      <AttemptList title="Attempts" attempts={setupAttempts} onSelect={onSelect} />
    </InspectorShell>
  );
}

export function FinalizationInspector({
  snapshot,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly onSelect: (selection: Selection) => void;
}) {
  const fin = snapshot.finalization;
  const finAttemptsAsc = snapshot.attempts.filter(a => a.scope === 'finalization');
  const finAttempts = [...finAttemptsAsc].reverse();
  const reviewFindings = latestReviewFindings(finAttemptsAsc);
  return (
    <InspectorShell title="Stage 4: Finalization" actionLabel="Close" onAction={() => onSelect(null)}>
      <div className="kv tabular-nums">
        <span>Status</span><strong>{fin.status}</strong>
        <span>Oracle</span>
        <strong>
          {fin.oracleConfigured && fin.oracleStatus
            ? `◆ ${formatOracleStatus(fin.oracleStatus)}`
            : 'not configured'}
        </strong>
        <span>Repairs / Reviews</span><span>{fin.repairCount} / {fin.reviewCount}</span>
        <span>Final Commit</span><code>{shortCommit(fin.checkpointCommit, 12)}</code>
        <span>Cost</span><span>{formatCost(fin.cost)}</span>
      </div>
      <CheckMatrix title="Latest Workspace Checks" checks={fin.latestChecks} />
      <FindingsList title="Latest Review Findings" findings={reviewFindings} />
      <StageStepList
        title={`Execution Chain (${fin.steps.length})`}
        stage="finalization"
        steps={fin.steps}
        showMeta
        onSelect={onSelect}
      />
      <AttemptList title="Attempts" attempts={finAttempts} onSelect={onSelect} />
    </InspectorShell>
  );
}

export function StageStepInspector({
  step,
  stage,
  onSelect,
}: {
  readonly step: DashboardStageStep;
  readonly stage: 'setup' | 'finalization';
  readonly onSelect: (selection: Selection) => void;
}) {
  const parentLabel = stage === 'setup' ? 'Setup' : 'Finalization';
  const { attemptId } = step;
  const hasFailedCheck = step.checks.some(c => !c.passed);
  return (
    <InspectorShell
      title={`${step.kind === 'oracle' ? '◆ ' : ''}${step.label}`}
      actionLabel={parentLabel}
      onAction={() => onSelect({ kind: stage })}
    >
      <div className="kv tabular-nums">
        <span>Stage</span><strong>{parentLabel}</strong>
        <span>Kind</span><span>{step.kind}</span>
        <span>Status</span><strong>{step.status}</strong>
        {step.trigger ? (
          <>
            <span>Trigger</span><strong>{step.trigger}</strong>
          </>
        ) : null}
        <span>Duration</span><span>{formatDuration(step.durationMs)}</span>
        <span>Cost</span><span>{formatCost(step.cost)}</span>
        <span>Commit</span><code>{shortCommit(step.commit, 12)}</code>
        {attemptId !== null ? (
          <>
            <span>Attempt</span>
            <span>
              <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: attemptId })}>
                #{attemptId}
              </button>
            </span>
          </>
        ) : null}
      </div>
      {step.summary ? (
        <>
          <h4>Summary</h4>
          <p className="prose">{step.summary}</p>
        </>
      ) : null}
      <CheckMatrix
        title={step.kind === 'oracle' ? 'Oracle Check' : 'Invariant Checks'}
        checks={step.checks}
      />
      <FindingsList title="Review Findings" findings={step.findings} />
      {!hasFailedCheck ? <DiagnosticsBox text={step.diagnostics} /> : null}
    </InspectorShell>
  );
}
