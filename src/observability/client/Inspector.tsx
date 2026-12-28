import type { DashboardSnapshot, DashboardStageStep } from '../model.ts';
import {
  formatAttemptKind,
  formatAttemptLabel,
  formatAttemptTarget,
  formatCompactCount,
  formatDuration,
  formatOracleStatus,
  latestReviewFindings,
  shortCommit,
} from './format.ts';
import {
  AttemptList,
  CheckMatrix,
  DiagnosticsBox,
  FindingsList,
  GuidanceList,
  InspectorShell,
  MissingEntity,
  StageStepList,
} from './inspector-primitives.tsx';
import type { Selection } from './selection.ts';

export type { Selection };

export interface InspectorProps {
  readonly snapshot: DashboardSnapshot;
  readonly selection: Selection;
  readonly onSelect: (selection: Selection) => void;
}

function RunOverviewInspector({
  snapshot,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly onSelect: (selection: Selection) => void;
}) {
  const skipped = snapshot.run?.skippedSources ?? [];
  const activeGuidance = snapshot.guidance.filter(g => g.active);
  const totalTokens = snapshot.totals.inputTokens + snapshot.totals.outputTokens;
  return (
    <InspectorShell title="Run Overview">
      <div className="kv tabular-nums">
        <span>Status</span><strong>{snapshot.run?.status ?? snapshot.availability}</strong>
        <span>Live</span><strong>{snapshot.live.active ? (snapshot.live.phase ?? 'active') : 'idle'}</strong>
        {snapshot.live.detail ? (
          <>
            <span>Activity</span><span>{snapshot.live.detail}</span>
          </>
        ) : null}
        <span>Setup</span>
        <span>
          <button type="button" className="pill-btn" onClick={() => onSelect({ kind: 'setup' })}>
            <span className="pill" data-status={snapshot.setup.status}>{snapshot.setup.status}</span>
          </button>
        </span>
        <span>Finalization</span>
        <span>
          <button type="button" className="pill-btn" onClick={() => onSelect({ kind: 'finalization' })}>
            <span className="pill" data-status={snapshot.finalization.status}>{snapshot.finalization.status}</span>
          </button>
        </span>
        {snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? (
          <>
            <span>Oracle</span>
            <span>
              <button type="button" className="pill-btn" onClick={() => onSelect({ kind: 'finalization' })}>
                <span className="pill" data-status={snapshot.finalization.oracleStatus}>
                  ◆ {formatOracleStatus(snapshot.finalization.oracleStatus)}
                </span>
              </button>
            </span>
          </>
        ) : null}
        <span>Head</span><code>{shortCommit(snapshot.run?.headCommit, 12)}</code>
        <span>Checkpoints</span><strong>{snapshot.checkpoints.length}</strong>
        <span>Active Guidance</span><strong>{activeGuidance.length}</strong>
        <span>Calls</span><strong>{snapshot.totals.calls}</strong>
        <span>Tokens</span>
        <strong title={`Input ${snapshot.totals.inputTokens.toLocaleString()} · Output ${snapshot.totals.outputTokens.toLocaleString()} · Cache R ${snapshot.totals.cacheRead.toLocaleString()} / W ${snapshot.totals.cacheWrite.toLocaleString()}`}>
          {formatCompactCount(totalTokens)}
        </strong>
        <span>Cost</span><strong>${snapshot.totals.cost.toFixed(4)}</strong>
      </div>
      <DiagnosticsBox title="Run Error" text={snapshot.run?.error ?? null} />
      {snapshot.run?.architecture ? (
        <>
          <h4>Architecture</h4>
          <p className="prose">{snapshot.run.architecture}</p>
        </>
      ) : null}
      {snapshot.checkpoints.length ? (
        <>
          <h4>Checkpoints</h4>
          <ul className="compact-list">
            {snapshot.checkpoints.map(cp => (
              <li key={cp.name}>
                <code>{cp.name}</code> ({shortCommit(cp.commit, 7)})
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {skipped.length ? (
        <>
          <h4>Skipped Sources ({skipped.length})</h4>
          <ul className="compact-list">
            {skipped.map(item => (
              <li key={item.path}>
                <code>{item.path}</code> — {item.reason}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <GuidanceList guidance={activeGuidance} showScope />
    </InspectorShell>
  );
}

function SetupInspector({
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
        <span>Cost</span><span>${snapshot.setup.cost.toFixed(4)}</span>
      </div>
      <StageStepList title="Pipeline Steps" stage="setup" steps={snapshot.setup.steps} onSelect={onSelect} />
      <AttemptList title="Attempts" attempts={setupAttempts} onSelect={onSelect} />
    </InspectorShell>
  );
}

function FinalizationInspector({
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
        <span>Cost</span><span>${fin.cost.toFixed(4)}</span>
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

function StageStepInspector({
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
        <span>Cost</span><span>${step.cost.toFixed(4)}</span>
        <span>Commit</span><code>{shortCommit(step.commit, 12)}</code>
        {attemptId !== null ? (
          <>
            <span>Attempt</span>
            <button
              type="button"
              className="link-btn"
              onClick={() => onSelect({ kind: 'attempt', id: attemptId })}
            >
              #{attemptId}
            </button>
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

function UnitInspector({
  snapshot,
  unitId,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly unitId: string;
  readonly onSelect: (selection: Selection) => void;
}) {
  const unit = snapshot.units.find(u => u.id === unitId);
  if (!unit) {
    return (
      <MissingEntity
        title="Unit Not Found"
        message={`Unit ${unitId} is no longer in the current plan.`}
        onClose={() => onSelect(null)}
      />
    );
  }
  const tasks = snapshot.tasks.filter(t => t.unitId === unit.id);
  const unitGuidance = snapshot.guidance.filter(
    g => g.active && (g.scope === 'global' || (g.scope === 'unit' && g.targetId === unit.id)),
  );
  const allUnitAttempts = snapshot.attempts.filter(a => a.unitId === unit.id);
  const lifecycleAttemptsAsc = allUnitAttempts.filter(a => a.taskId === null);
  const lifecycleAttempts = [...lifecycleAttemptsAsc].reverse();
  const latestCheckAttempt = lifecycleAttempts.find(a => a.kind === 'check' && a.checks.length);
  const reviewFindings = latestReviewFindings(lifecycleAttemptsAsc);
  const recentTaskAttempts = allUnitAttempts.filter(a => a.taskId !== null).slice(-12).reverse();

  return (
    <InspectorShell title={`Unit: ${unit.id}`} actionLabel="Close" onAction={() => onSelect(null)}>
      <div className="kv tabular-nums">
        <span>Status</span><strong>{unit.status}</strong>
        {unit.needsReverify ? (
          <>
            <span>Reverify</span>
            <span><span className="pill" data-status="paused">needed</span></span>
          </>
        ) : null}
        <span>Root</span><code>{unit.root}</code>
        <span>Package</span><code>{unit.packageName ?? '-'}</code>
        <span>Merged Commit</span><code>{shortCommit(unit.mergedCommit, 12)}</code>
        <span>Branch Commit</span><code>{shortCommit(unit.branchCommit, 12)}</code>
        <span>Repairs / Reviews</span><span>{unit.repairAttempts} / {unit.reviewRounds}</span>
        <span>Attempts</span><span>{unit.attemptCount}</span>
        <span>Cost</span><span>${unit.cost.toFixed(4)}</span>
      </div>
      <h4>Contract</h4>
      <p className="prose">{unit.contract}</p>
      <h4>Tasks ({unit.taskDone}/{unit.taskTotal})</h4>
      <ul className="compact-list">
        {tasks.map(task => (
          <li key={task.id}>
            <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'task', id: task.id })}>
              {task.id}
            </button>{' '}
            <span className="pill" data-status={task.status}>{task.status}</span>
          </li>
        ))}
      </ul>
      <CheckMatrix title="Latest Unit Checks" checks={latestCheckAttempt?.checks ?? []} />
      <FindingsList title="Latest Unit Review Findings" findings={reviewFindings} />
      <AttemptList
        title={`Verify, Review & Merge (${lifecycleAttempts.length})`}
        attempts={lifecycleAttempts}
        onSelect={onSelect}
        showDuration
      />
      <GuidanceList guidance={unitGuidance} />
      <AttemptList
        title="Recent Task Attempts"
        attempts={recentTaskAttempts}
        onSelect={onSelect}
        showTaskPrefix
      />
    </InspectorShell>
  );
}

function TaskInspector({
  snapshot,
  taskId,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly taskId: string;
  readonly onSelect: (selection: Selection) => void;
}) {
  const task = snapshot.tasks.find(t => t.id === taskId);
  if (!task) {
    return (
      <MissingEntity
        title="Task Not Found"
        message={`Task ${taskId} is no longer in the current plan.`}
        onClose={() => onSelect(null)}
      />
    );
  }
  const taskAttempts = snapshot.attempts.filter(a => a.taskId === task.id).reverse();
  const taskCost = taskAttempts.reduce((sum, a) => sum + (a.cost ?? 0), 0);
  const taskGuidance = snapshot.guidance.filter(
    g => g.active && (
      g.scope === 'global'
      || (g.scope === 'unit' && g.targetId === task.unitId)
      || (g.scope === 'task' && g.targetId === task.id)
    ),
  );
  return (
    <InspectorShell
      title={`Task: ${task.id}`}
      actionLabel="Unit"
      onAction={() => onSelect({ kind: 'unit', id: task.unitId })}
    >
      <div className="kv tabular-nums">
        <span>Status</span><strong>{task.status}</strong>
        <span>Unit</span><code>{task.unitId}</code>
        <span>Attempts</span><strong>{task.attempts}</strong>
        <span>Commit</span><code>{shortCommit(task.commitSha, 12)}</code>
        <span>Cost</span><span>${taskCost.toFixed(4)}</span>
      </div>
      <h4>Description</h4>
      <p className="prose">{task.description}</p>
      <h4>Source Files</h4>
      <ul className="compact-list">{task.sources.map(src => <li key={src}><code>{src}</code></li>)}</ul>
      <h4>Target Files</h4>
      <ul className="compact-list">{task.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
      <GuidanceList guidance={taskGuidance} />
      <AttemptList title="Attempts" attempts={taskAttempts} onSelect={onSelect} />
    </InspectorShell>
  );
}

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

function AttemptInspector({
  snapshot,
  attemptId,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly attemptId: number;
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
        <span>Duration</span><span>{formatDuration(attempt.durationMs)}</span>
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
        <span>Cost</span><span>${(attempt.cost ?? 0).toFixed(4)}</span>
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

export function Inspector({ snapshot, selection, onSelect }: InspectorProps) {
  if (!selection) {
    return <RunOverviewInspector snapshot={snapshot} onSelect={onSelect} />;
  }
  switch (selection.kind) {
    case 'setup':
      return <SetupInspector snapshot={snapshot} onSelect={onSelect} />;
    case 'finalization':
      return <FinalizationInspector snapshot={snapshot} onSelect={onSelect} />;
    case 'stage-step': {
      const steps = selection.stage === 'setup' ? snapshot.setup.steps : snapshot.finalization.steps;
      const step = steps.find(s => s.id === selection.id);
      if (!step) {
        return (
          <MissingEntity
            title="Stage Step Not Found"
            message={`Step ${selection.id} is no longer in this run.`}
            onClose={() => onSelect({ kind: selection.stage })}
          />
        );
      }
      return <StageStepInspector step={step} stage={selection.stage} onSelect={onSelect} />;
    }
    case 'unit':
      return <UnitInspector snapshot={snapshot} unitId={selection.id} onSelect={onSelect} />;
    case 'task':
      return <TaskInspector snapshot={snapshot} taskId={selection.id} onSelect={onSelect} />;
    case 'attempt':
      return <AttemptInspector snapshot={snapshot} attemptId={selection.id} onSelect={onSelect} />;
  }
}
